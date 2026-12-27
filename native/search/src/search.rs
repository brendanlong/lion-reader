//! Owner-filtered BM25 top-k.
//!
//! Tantivy prunes top-k with block-max WAND only when the whole query is a
//! union or an intersection of plain term queries (`BooleanWeight::
//! for_each_pruning`); adding a filter clause such as a `TermSetQuery` makes it
//! score every match. So the filter isn't a clause here: [`OwnerFilteredWeight`]
//! applies it itself, with one of two strategies picked per query from
//! document frequencies (which the term dictionaries hold, so choosing reads
//! no postings):
//!
//! - **WAND**: the terms alone run block-max WAND, and a candidate whose owner
//!   isn't wanted is dropped before it reaches the collector, the same way
//!   Tantivy drops deleted documents. The threshold then only rises with
//!   wanted documents, and WAND skips every block whose best possible score
//!   can't beat it, so only candidates scoring above the current k-th best are
//!   ever checked against the filter.
//! - **Filter-driven**: when the owners hold fewer documents than the rarest
//!   term matches, intersecting the terms with the owners' postings visits at
//!   most the owners' matching documents, fewer than WAND would walk.
//!
//! A feed's documents can also have a floor: the lowest entry id the user
//! holds from it. Entry ids are UUIDv7, so ordered by creation, and every
//! entry created after a subscription is fanned out to the subscriber; the
//! floor drops the feed's history from before they subscribed, which they
//! can't see.
//!
//! The few entries a user sees through no active owner (starred or collected
//! from a source they've left) come as explicit ids, ranked by a second, tiny
//! query and merged in.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tantivy::collector::TopDocs;
use tantivy::columnar::Column;
use tantivy::query::{
    BooleanQuery, BoostQuery, EmptyScorer, EnableScoring, Explanation, Occur, Query, QueryClone,
    Scorer, TermQuery, TermSetQuery, Weight, intersect_scorers,
};
use tantivy::schema::{Field, IndexRecordOption};
use tantivy::{DocId, DocSet, Score, Searcher, SegmentReader, TERMINATED, TantivyError, Term};
use uuid::Uuid;

use crate::schema::{ANALYZER, Fields, OwnerKind, id_term, owner_key};

/// Use the filter-driven strategy when the owners hold fewer documents than
/// the rarest query term matches: walking the owners' postings then visits
/// fewer documents than the term's own posting list.
const FILTER_DRIVEN_MAX_RATIO: f64 = 1.0;

/// The deepest result a request may reach (`offset + limit`): each query
/// collects that many hits per segment.
pub const MAX_RESULTS: usize = 1000;

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    Wand,
    FilterDriven,
}

#[derive(serde::Deserialize)]
pub struct SearchRequest {
    pub query: String,
    #[serde(default)]
    pub feed_ids: Vec<Uuid>,
    /// Per feed in `feed_ids`, the lowest entry id the user may hold from it.
    #[serde(default)]
    pub feed_floors: HashMap<Uuid, Uuid>,
    #[serde(default)]
    pub subscription_ids: Vec<Uuid>,
    pub user_id: Option<Uuid>,
    /// Entries to consider whatever their owner.
    #[serde(default)]
    pub entry_ids: Vec<Uuid>,
    pub limit: usize,
    #[serde(default)]
    pub offset: usize,
}

#[derive(serde::Serialize)]
pub struct Hit {
    pub id: Uuid,
    pub score: Score,
}

#[derive(serde::Serialize)]
pub struct SearchResponse {
    pub hits: Vec<Hit>,
    /// The owner search's strategy; `None` when it didn't run.
    pub strategy: Option<Strategy>,
    /// Documents checked against the filter (WAND: those scoring above the
    /// threshold; filter-driven: the owners' matching documents), and how
    /// many were collected.
    pub candidates: u64,
    pub accepted: u64,
    /// Sum of the owners' document frequencies, and the rarest term's.
    pub owner_docs: u64,
    pub rarest_term_docs: u64,
    pub micros: u128,
}

/// An owner key and, for a feed, its floor.
type Owner = (String, Option<u128>);

pub fn search(
    searcher: &Searcher,
    fields: &Fields,
    analyzer: &mut tantivy::tokenizer::TextAnalyzer,
    request: &SearchRequest,
) -> tantivy::Result<SearchResponse> {
    search_with(searcher, fields, analyzer, request, None)
}

/// [`search`], with the owner search's strategy forced when `forced` is set
/// (both must return the same hits).
fn search_with(
    searcher: &Searcher,
    fields: &Fields,
    analyzer: &mut tantivy::tokenizer::TextAnalyzer,
    request: &SearchRequest,
    forced: Option<Strategy>,
) -> tantivy::Result<SearchResponse> {
    let started = std::time::Instant::now();
    let mut response = SearchResponse {
        hits: vec![],
        strategy: None,
        candidates: 0,
        accepted: 0,
        owner_docs: 0,
        rarest_term_docs: 0,
        micros: 0,
    };
    let terms = query_terms(fields, analyzer, &request.query);
    if terms.is_empty() || request.limit == 0 {
        response.micros = started.elapsed().as_micros();
        return Ok(response);
    }
    let owners: Vec<Owner> = request
        .feed_ids
        .iter()
        .map(|id| {
            let floor = request.feed_floors.get(id).map(Uuid::as_u128);
            (owner_key(OwnerKind::Feed, id), floor)
        })
        .chain(
            request
                .subscription_ids
                .iter()
                .map(|id| (owner_key(OwnerKind::Subscription, id), None)),
        )
        .chain(
            request
                .user_id
                .iter()
                .map(|id| (owner_key(OwnerKind::User, id), None)),
        )
        .collect();

    let mut rarest_term_docs = u64::MAX;
    for term in &terms {
        rarest_term_docs = rarest_term_docs.min(searcher.doc_freq(term)?);
    }
    response.rarest_term_docs = rarest_term_docs;
    for (owner, _) in &owners {
        response.owner_docs += searcher.doc_freq(&Term::from_field_text(fields.owner, owner))?;
    }

    let terms_query: Box<dyn Query> = if terms.len() == 1 {
        // A one-clause BooleanQuery isn't pruned; a bare TermQuery is.
        Box::new(TermQuery::new(
            terms[0].clone(),
            IndexRecordOption::WithFreqs,
        ))
    } else {
        Box::new(BooleanQuery::new(
            terms
                .iter()
                .map(|term| {
                    (
                        Occur::Must,
                        Box::new(TermQuery::new(term.clone(), IndexRecordOption::WithFreqs))
                            as Box<dyn Query>,
                    )
                })
                .collect(),
        ))
    };
    // Each query's top `offset + limit`, merged, then paged.
    let top_k = TopDocs::with_limit(request.offset + request.limit).order_by_score();
    let mut ranked = vec![];

    if rarest_term_docs > 0 && response.owner_docs > 0 {
        let strategy = forced.unwrap_or(
            if (response.owner_docs as f64) < rarest_term_docs as f64 * FILTER_DRIVEN_MAX_RATIO {
                Strategy::FilterDriven
            } else {
                Strategy::Wand
            },
        );
        let stats = Arc::new(FilterStats::default());
        let query = OwnerFilteredQuery {
            inner: terms_query.box_clone(),
            owners: Arc::new(owners),
            owner_field: fields.owner,
            filter_driven: strategy == Strategy::FilterDriven,
            stats: stats.clone(),
        };
        ranked.extend(searcher.search(&query, &top_k)?);
        response.strategy = Some(strategy);
        response.candidates = stats.candidates.load(Ordering::Relaxed);
        response.accepted = stats.accepted.load(Ordering::Relaxed);
    }

    if rarest_term_docs > 0 && !request.entry_ids.is_empty() {
        // Boosted to 0, so a hit scores as the terms alone, as above.
        let ids = TermSetQuery::new(request.entry_ids.iter().map(|id| id_term(fields, id)));
        let query = BooleanQuery::new(vec![
            (Occur::Must, terms_query),
            (Occur::Must, Box::new(BoostQuery::new(Box::new(ids), 0.0))),
        ]);
        ranked.extend(searcher.search(&query, &top_k)?);
    }

    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut seen = HashSet::new();
    for (score, address) in ranked {
        let fast = searcher.segment_reader(address.segment_ord).fast_fields();
        let hi = fast.u64("id_hi")?.first(address.doc_id);
        let lo = fast.u64("id_lo")?.first(address.doc_id);
        if let (Some(hi), Some(lo)) = (hi, lo) {
            let id = Uuid::from_u64_pair(hi, lo);
            if seen.insert(id) {
                response.hits.push(Hit { id, score });
            }
        }
    }
    response.hits = response
        .hits
        .into_iter()
        .skip(request.offset)
        .take(request.limit)
        .collect();
    response.micros = started.elapsed().as_micros();
    Ok(response)
}

/// The query's distinct terms after analysis; all must match, as with
/// `plainto_tsquery`.
fn query_terms(
    fields: &Fields,
    analyzer: &mut tantivy::tokenizer::TextAnalyzer,
    text: &str,
) -> Vec<Term> {
    debug_assert_eq!(ANALYZER, "lion_english");
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    let mut stream = analyzer.token_stream(text);
    while let Some(token) = stream.next() {
        if seen.insert(token.text.clone()) {
            terms.push(Term::from_field_text(fields.text, &token.text));
        }
    }
    terms
}

#[derive(Default)]
struct FilterStats {
    candidates: AtomicU64,
    accepted: AtomicU64,
}

/// `inner` restricted to the documents of `owners` (above each feed's floor).
struct OwnerFilteredQuery {
    inner: Box<dyn Query>,
    owners: Arc<Vec<Owner>>,
    owner_field: Field,
    filter_driven: bool,
    stats: Arc<FilterStats>,
}

impl Clone for OwnerFilteredQuery {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.box_clone(),
            owners: self.owners.clone(),
            owner_field: self.owner_field,
            filter_driven: self.filter_driven,
            stats: self.stats.clone(),
        }
    }
}

impl std::fmt::Debug for OwnerFilteredQuery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OwnerFilteredQuery")
            .field("inner", &self.inner)
            .field("owners", &self.owners.len())
            .field("filter_driven", &self.filter_driven)
            .finish()
    }
}

impl Query for OwnerFilteredQuery {
    fn weight(&self, enable_scoring: EnableScoring<'_>) -> tantivy::Result<Box<dyn Weight>> {
        let owner_postings = if self.filter_driven {
            let terms = self
                .owners
                .iter()
                .map(|(owner, _)| Term::from_field_text(self.owner_field, owner));
            Some(TermSetQuery::new(terms).weight(enable_scoring)?)
        } else {
            None
        };
        Ok(Box::new(OwnerFilteredWeight {
            inner: self.inner.weight(enable_scoring)?,
            owner_postings,
            owners: self.owners.clone(),
            stats: self.stats.clone(),
        }))
    }
}

struct OwnerFilteredWeight {
    inner: Box<dyn Weight>,
    /// Filter-driven only: the owners' postings, intersected with `inner`.
    owner_postings: Option<Box<dyn Weight>>,
    owners: Arc<Vec<Owner>>,
    stats: Arc<FilterStats>,
}

/// One segment's view of the filter, read from fast fields per document.
struct SegmentFilter {
    owner_ords: Column<u64>,
    /// Dictionary ordinal of each wanted owner here → its floor.
    wanted: HashMap<u64, Option<u128>>,
    id_hi: Column<u64>,
    id_lo: Column<u64>,
}

impl SegmentFilter {
    /// `None` if no wanted owner has documents in this segment.
    fn new(reader: &SegmentReader, owners: &[Owner]) -> tantivy::Result<Option<Self>> {
        let Some(column) = reader.fast_fields().str("owner")? else {
            return Ok(None);
        };
        let mut wanted = HashMap::with_capacity(owners.len());
        for (owner, floor) in owners {
            if let Some(ord) = column
                .dictionary()
                .term_ord(owner)
                .map_err(|e| TantivyError::InternalError(e.to_string()))?
            {
                wanted.insert(ord, *floor);
            }
        }
        if wanted.is_empty() {
            return Ok(None);
        }
        Ok(Some(Self {
            owner_ords: column.ords().clone(),
            wanted,
            id_hi: reader.fast_fields().u64("id_hi")?,
            id_lo: reader.fast_fields().u64("id_lo")?,
        }))
    }

    /// The document's owner's floor: `None` if its owner isn't wanted,
    /// `Some(None)` if wanted with no floor. Reads only the owner column.
    fn owner_floor(&self, doc: DocId) -> Option<Option<u128>> {
        self.owner_ords
            .first(doc)
            .and_then(|ord| self.wanted.get(&ord).copied())
    }

    /// Whether the document's id is at least `floor`. Reads the id columns,
    /// whose values are random, so each check is likely a page fault cold:
    /// callers check it last, only for documents that would be collected.
    fn above_floor(&self, doc: DocId, floor: Option<u128>) -> bool {
        let Some(floor) = floor else {
            return true;
        };
        let hi = self.id_hi.first(doc).unwrap_or(0);
        let lo = self.id_lo.first(doc).unwrap_or(0);
        ((hi as u128) << 64 | lo as u128) >= floor
    }

    fn accepts(&self, doc: DocId) -> bool {
        self.owner_floor(doc)
            .is_some_and(|floor| self.above_floor(doc, floor))
    }
}

impl Weight for OwnerFilteredWeight {
    /// Unpruned iteration (counting, explain): every inner match, filtered.
    fn scorer(&self, reader: &SegmentReader, boost: Score) -> tantivy::Result<Box<dyn Scorer>> {
        let Some(filter) = SegmentFilter::new(reader, &self.owners)? else {
            return Ok(Box::new(EmptyScorer));
        };
        Ok(Box::new(FilteredScorer::new(
            self.inner.scorer(reader, boost)?,
            filter,
        )))
    }

    fn explain(&self, reader: &SegmentReader, doc: DocId) -> tantivy::Result<Explanation> {
        self.inner.explain(reader, doc)
    }

    fn for_each_pruning(
        &self,
        threshold: Score,
        reader: &SegmentReader,
        callback: &mut dyn FnMut(DocId, Score) -> Score,
    ) -> tantivy::Result<()> {
        let Some(filter) = SegmentFilter::new(reader, &self.owners)? else {
            return Ok(());
        };
        let mut current = threshold;
        let (mut candidates, mut accepted) = (0u64, 0u64);
        if let Some(owner_postings) = &self.owner_postings {
            // The owners' postings score 0, so a hit scores as under WAND.
            let mut scorer = intersect_scorers(
                vec![
                    self.inner.scorer(reader, 1.0)?,
                    owner_postings.scorer(reader, 0.0)?,
                ],
                reader.num_docs(),
            );
            let mut doc = scorer.doc();
            while doc != TERMINATED {
                candidates += 1;
                // The owner postings guarantee a wanted owner; its floor is
                // checked only once the score would enter the top k.
                if let Some(floor) = filter.owner_floor(doc) {
                    let score = scorer.score();
                    if score > current && filter.above_floor(doc, floor) {
                        accepted += 1;
                        current = callback(doc, score);
                    }
                }
                doc = scorer.advance();
            }
        } else {
            self.inner
                .for_each_pruning(threshold, reader, &mut |doc, score| {
                    candidates += 1;
                    if filter.accepts(doc) {
                        accepted += 1;
                        current = callback(doc, score);
                    }
                    current
                })?;
        }
        self.stats
            .candidates
            .fetch_add(candidates, Ordering::Relaxed);
        self.stats.accepted.fetch_add(accepted, Ordering::Relaxed);
        Ok(())
    }
}

/// `inner`'s documents that `filter` accepts.
struct FilteredScorer {
    inner: Box<dyn Scorer>,
    filter: SegmentFilter,
}

impl FilteredScorer {
    fn new(inner: Box<dyn Scorer>, filter: SegmentFilter) -> Self {
        let mut scorer = Self { inner, filter };
        scorer.skip_rejected();
        scorer
    }

    fn skip_rejected(&mut self) -> DocId {
        let mut doc = self.inner.doc();
        while doc != TERMINATED && !self.filter.accepts(doc) {
            doc = self.inner.advance();
        }
        doc
    }
}

impl DocSet for FilteredScorer {
    fn advance(&mut self) -> DocId {
        self.inner.advance();
        self.skip_rejected()
    }

    fn seek(&mut self, target: DocId) -> DocId {
        self.inner.seek(target);
        self.skip_rejected()
    }

    fn doc(&self) -> DocId {
        self.inner.doc()
    }

    fn size_hint(&self) -> u32 {
        self.inner.size_hint()
    }
}

impl Scorer for FilteredScorer {
    fn score(&mut self) -> Score {
        self.inner.score()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{EntryDoc, analyzer, build_schema, id_term, to_document};
    use tantivy::Index;

    /// Deterministic xorshift, so failures reproduce.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    const WORDS: [&str; 12] = [
        "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india",
        "juliet", "kilo", "lima",
    ];

    /// Owners 0..8 are feeds, 8..10 subscriptions, 10..12 users.
    fn owner(n: u64) -> (OwnerKind, Uuid) {
        let kind = match n {
            0..8 => OwnerKind::Feed,
            8..10 => OwnerKind::Subscription,
            _ => OwnerKind::User,
        };
        (kind, Uuid::from_u64_pair(0xFEED, n))
    }

    /// Several segments with deletes and re-adds, like a synced index.
    fn build_index() -> (Index, Fields) {
        let (schema, fields) = build_schema();
        let index = Index::create_in_ram(schema);
        index.tokenizers().register(ANALYZER, analyzer());
        let mut writer = index.writer_with_num_threads(1, 20_000_000).unwrap();
        let mut rng = Rng(0x9E3779B97F4A7C15);
        for batch in 0..4u64 {
            for i in 0..1500u64 {
                // Skewed: early words are common, late ones rare.
                let len = 5 + rng.below(60);
                let text: Vec<&str> = (0..len)
                    .map(|_| WORDS[(rng.below(12) * rng.below(12) / 11) as usize])
                    .collect();
                let (owner_kind, owner_id) = owner(rng.below(12));
                let entry = EntryDoc {
                    id: Uuid::from_u64_pair(batch, i),
                    owner_kind,
                    owner_id,
                    text: format!("<p>{}</p>", text.join(" ")),
                    published_or_fetched_at_us: 0,
                    updated_at_us: 0,
                };
                writer.delete_term(id_term(&fields, &entry.id));
                writer.add_document(to_document(&fields, &entry)).unwrap();
            }
            // Delete some of the previous batch.
            if batch > 0 {
                for i in (0..1500u64).step_by(7) {
                    writer.delete_term(id_term(&fields, &Uuid::from_u64_pair(batch - 1, i)));
                }
            }
            writer.commit().unwrap();
        }
        (index, fields)
    }

    /// Every match scored, filtered, sorted: what the pruned paths must equal.
    fn brute_force(
        index: &Index,
        fields: &Fields,
        request: &SearchRequest,
        wanted: &HashMap<String, Option<u128>>,
    ) -> Vec<(Uuid, Score)> {
        let wanted_ids: HashSet<Uuid> = request.entry_ids.iter().copied().collect();
        let searcher = index.reader().unwrap().searcher();
        let mut tokenizer = index.tokenizers().get(ANALYZER).unwrap();
        let terms = query_terms(fields, &mut tokenizer, &request.query);
        let query = BooleanQuery::new(
            terms
                .into_iter()
                .map(|t| {
                    (
                        Occur::Must,
                        Box::new(TermQuery::new(t, IndexRecordOption::WithFreqs)) as Box<dyn Query>,
                    )
                })
                .collect(),
        );
        let weight = query
            .weight(EnableScoring::enabled_from_searcher(&searcher))
            .unwrap();
        let mut all = vec![];
        for reader in searcher.segment_readers() {
            let column = reader.fast_fields().str("owner").unwrap().unwrap();
            let hi = reader.fast_fields().u64("id_hi").unwrap();
            let lo = reader.fast_fields().u64("id_lo").unwrap();
            let alive = reader.alive_bitset();
            weight
                .for_each(reader, &mut |doc, score| {
                    if alive.is_some_and(|a| a.is_deleted(doc)) {
                        return;
                    }
                    let ord = column.ords().first(doc).unwrap();
                    let mut key = vec![];
                    column.dictionary().ord_to_term(ord, &mut key).unwrap();
                    let id = Uuid::from_u64_pair(hi.first(doc).unwrap(), lo.first(doc).unwrap());
                    let by_owner = match wanted.get(std::str::from_utf8(&key).unwrap()) {
                        Some(None) => true,
                        Some(Some(floor)) => id.as_u128() >= *floor,
                        None => false,
                    };
                    if by_owner || wanted_ids.contains(&id) {
                        all.push((id, score));
                    }
                })
                .unwrap();
        }
        all.sort_by(|a, b| b.1.total_cmp(&a.1));
        all.into_iter()
            .skip(request.offset)
            .take(request.limit)
            .collect()
    }

    /// Feeds, subscriptions, user, (feed, floor) pairs, by owner number, and
    /// extra entry ids.
    type Filter = (Vec<u64>, Vec<u64>, Option<u64>, Vec<(u64, Uuid)>, Vec<Uuid>);

    /// Every 5th entry of `batch`: a spread of owners and words.
    fn some_ids(batch: u64) -> Vec<Uuid> {
        (0..1500)
            .step_by(5)
            .map(|i| Uuid::from_u64_pair(batch, i))
            .collect()
    }

    #[test]
    fn every_strategy_returns_the_brute_force_top_k() {
        let (index, fields) = build_index();
        let searcher = index.reader().unwrap().searcher();
        assert!(searcher.segment_readers().len() > 1);
        let mut tokenizer = index.tokenizers().get(ANALYZER).unwrap();
        let queries = ["alpha", "kilo", "alpha bravo", "india juliet", "the lima"];
        // A selective filter (one feed), a broad one, every owner kind, feeds
        // with floors (batch 2 onwards of feed 0; batch 3 of feed 7), extra
        // ids alone, extra ids alongside owners, some of them theirs, and
        // extra ids below a feed's floor.
        let floor = |batch: u64| Uuid::from_u64_pair(batch, 0);
        let filters: [Filter; 7] = [
            (vec![3], vec![], None, vec![], vec![]),
            (vec![0, 1, 2, 4, 5, 6], vec![8], Some(10), vec![], vec![]),
            (vec![7], vec![9], Some(11), vec![], vec![]),
            (
                vec![0, 7],
                vec![],
                None,
                vec![(0, floor(2)), (7, floor(3))],
                vec![],
            ),
            (vec![], vec![], None, vec![], some_ids(3)),
            (vec![1, 2], vec![], None, vec![], some_ids(3)),
            (vec![0], vec![], None, vec![(0, floor(2))], some_ids(1)),
        ];
        for query in queries {
            for (feeds, subs, user, floors, entry_ids) in &filters {
                for offset in [0, 5] {
                    let request = SearchRequest {
                        query: query.into(),
                        feed_floors: floors.iter().map(|&(n, f)| (owner(n).1, f)).collect(),
                        feed_ids: feeds.iter().map(|&n| owner(n).1).collect(),
                        subscription_ids: subs.iter().map(|&n| owner(n).1).collect(),
                        user_id: user.map(|n| owner(n).1),
                        entry_ids: entry_ids.clone(),
                        limit: 10,
                        offset,
                    };
                    let wanted: HashMap<String, Option<u128>> = feeds
                        .iter()
                        .chain(subs)
                        .chain(user)
                        .map(|&n| {
                            let (kind, id) = owner(n);
                            let floor = floors.iter().find(|f| f.0 == n).map(|f| f.1.as_u128());
                            (owner_key(kind, &id), floor)
                        })
                        .collect();
                    let expected = brute_force(&index, &fields, &request, &wanted);
                    assert!(!expected.is_empty(), "{query} matched nothing");
                    for strategy in [Strategy::Wand, Strategy::FilterDriven] {
                        let got = search_with(
                            &searcher,
                            &fields,
                            &mut tokenizer,
                            &request,
                            Some(strategy),
                        )
                        .unwrap();
                        let got: Vec<(Uuid, Score)> =
                            got.hits.iter().map(|h| (h.id, h.score)).collect();
                        // Equal scores may tie-break differently; compare scores
                        // position by position and ids as sets per score.
                        assert_eq!(got.len(), expected.len(), "{query} {strategy:?}");
                        for (g, e) in got.iter().zip(&expected) {
                            assert!(
                                (g.1 - e.1).abs() < 1e-4,
                                "{query} {strategy:?}: {g:?} vs {e:?}"
                            );
                        }
                        let ids_above_last_score = |v: &[(Uuid, Score)]| -> HashSet<Uuid> {
                            let last = v.last().unwrap().1;
                            v.iter()
                                .filter(|x| x.1 > last + 1e-4)
                                .map(|x| x.0)
                                .collect()
                        };
                        assert_eq!(ids_above_last_score(&got), ids_above_last_score(&expected));
                    }
                }
            }
        }
    }

    #[test]
    fn wand_checks_fewer_candidates_than_there_are_matches() {
        let (index, fields) = build_index();
        let searcher = index.reader().unwrap().searcher();
        let mut tokenizer = index.tokenizers().get(ANALYZER).unwrap();
        let request = SearchRequest {
            query: "alpha".into(),
            feed_ids: (0..8).map(|n| owner(n).1).collect(),
            feed_floors: HashMap::new(),
            subscription_ids: vec![],
            user_id: None,
            entry_ids: vec![],
            limit: 10,
            offset: 0,
        };
        let response = search_with(
            &searcher,
            &fields,
            &mut tokenizer,
            &request,
            Some(Strategy::Wand),
        )
        .unwrap();
        assert!(
            response.candidates < response.rarest_term_docs / 2,
            "{} candidates of {} matches",
            response.candidates,
            response.rarest_term_docs
        );
    }

    #[test]
    fn upserting_an_id_again_replaces_it() {
        let (index, fields) = build_index();
        let mut writer: tantivy::IndexWriter =
            index.writer_with_num_threads(1, 20_000_000).unwrap();
        let id = Uuid::from_u64_pair(0, 1);
        let entry = EntryDoc {
            id,
            owner_kind: OwnerKind::Feed,
            owner_id: owner(0).1,
            text: "zulu".into(),
            published_or_fetched_at_us: 0,
            updated_at_us: 0,
        };
        for _ in 0..2 {
            writer.delete_term(id_term(&fields, &id));
            writer.add_document(to_document(&fields, &entry)).unwrap();
            writer.commit().unwrap();
        }
        let searcher = index.reader().unwrap().searcher();
        let mut tokenizer = index.tokenizers().get(ANALYZER).unwrap();
        let request = SearchRequest {
            query: "zulu".into(),
            feed_ids: vec![owner(0).1],
            feed_floors: HashMap::new(),
            subscription_ids: vec![],
            user_id: None,
            entry_ids: vec![],
            limit: 10,
            offset: 0,
        };
        let hits = search(&searcher, &fields, &mut tokenizer, &request)
            .unwrap()
            .hits;
        assert_eq!(hits.iter().map(|h| h.id).collect::<Vec<_>>(), vec![id]);
    }
}
