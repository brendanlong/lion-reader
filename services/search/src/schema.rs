//! The index's schema, its analyzer, and turning an entry into a document.

use tantivy::schema::{
    BytesOptions, DateOptions, DateTimePrecision, Field, IndexRecordOption, STRING, Schema,
    TextFieldIndexing, TextOptions,
};
use tantivy::tokenizer::{
    Language, LowerCaser, RemoveLongFilter, SimpleTokenizer, Stemmer, StopWordFilter, TextAnalyzer,
};
use tantivy::{DateTime, TantivyDocument, Term};
use uuid::Uuid;

/// The analyzer's name in the index's tokenizer manager.
pub const ANALYZER: &str = "lion_english";

/// Tokens longer than this are dropped, as Postgres drops words over 2047
/// bytes; nothing real is this long, and it bounds the term dictionary.
const MAX_TOKEN_LEN: usize = 64;

#[derive(Clone, Copy)]
pub struct Fields {
    /// The entry id as 16 bytes, indexed so an upsert or delete can replace it.
    pub id: Field,
    /// The id again as two u64 fast fields: a hit's id is read from these
    /// columns (16 bytes per hit) instead of the compressed doc store.
    pub id_hi: Field,
    pub id_lo: Field,
    /// Title + body, as `entries.search_vector` sees them.
    pub text: Field,
    /// The entry's owner as one tagged string (`owner_key`): indexed for the
    /// filter-driven strategy, fast for the WAND strategy's per-candidate check.
    pub owner: Field,
    pub published: Field,
    pub updated: Field,
}

pub fn build_schema() -> (Schema, Fields) {
    let mut builder = Schema::builder();
    let id = builder.add_bytes_field("id", BytesOptions::default().set_indexed());
    let id_hi = builder.add_u64_field("id_hi", tantivy::schema::FAST);
    let id_lo = builder.add_u64_field("id_lo", tantivy::schema::FAST);
    // Frequencies but no positions: plainto_tsquery has no phrases, and
    // positions would roughly double the postings.
    let text = builder.add_text_field(
        "text",
        TextOptions::default().set_indexing_options(
            TextFieldIndexing::default()
                .set_tokenizer(ANALYZER)
                .set_index_option(IndexRecordOption::WithFreqs),
        ),
    );
    let owner = builder.add_text_field("owner", STRING | tantivy::schema::FAST);
    let date = DateOptions::default()
        .set_fast()
        .set_precision(DateTimePrecision::Microseconds);
    let published = builder.add_date_field("published_or_fetched_at", date.clone());
    let updated = builder.add_date_field("updated_at", date);
    let schema = builder.build();
    (
        schema,
        Fields {
            id,
            id_hi,
            id_lo,
            text,
            owner,
            published,
            updated,
        },
    )
}

/// The `english` text search configuration's closest equivalent: lowercase,
/// English stop words, Snowball English stemming.
pub fn analyzer() -> TextAnalyzer {
    TextAnalyzer::builder(SimpleTokenizer::default())
        .filter(RemoveLongFilter::limit(MAX_TOKEN_LEN))
        .filter(LowerCaser)
        .filter(StopWordFilter::new(Language::English).expect("English stop words are built in"))
        .filter(Stemmer::new(Language::English))
        .build()
}

#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OwnerKind {
    Feed,
    Subscription,
    User,
}

/// The `owner` field's value. Exactly one owner column is set per entry
/// (`entries_owner_matches_type`), so one tagged field holds all three.
pub fn owner_key(kind: OwnerKind, id: &Uuid) -> String {
    let tag = match kind {
        OwnerKind::Feed => 'f',
        OwnerKind::Subscription => 's',
        OwnerKind::User => 'u',
    };
    format!("{tag}{}", id.simple())
}

#[derive(serde::Deserialize)]
pub struct EntryDoc {
    pub id: Uuid,
    pub owner_kind: OwnerKind,
    pub owner_id: Uuid,
    /// `left(title || ' ' || coalesce(nullif(content_cleaned, ''), content_original, ''), 300000)`,
    /// the same text `entries.search_vector` is generated from. HTML.
    pub text: String,
    pub published_or_fetched_at_us: i64,
    pub updated_at_us: i64,
}

pub fn id_term(fields: &Fields, id: &Uuid) -> Term {
    Term::from_field_bytes(fields.id, id.as_bytes())
}

pub fn to_document(fields: &Fields, entry: &EntryDoc) -> TantivyDocument {
    let (hi, lo) = entry.id.as_u64_pair();
    let mut doc = TantivyDocument::new();
    doc.add_bytes(fields.id, entry.id.as_bytes());
    doc.add_u64(fields.id_hi, hi);
    doc.add_u64(fields.id_lo, lo);
    doc.add_text(fields.text, html_to_text(&entry.text));
    doc.add_text(fields.owner, owner_key(entry.owner_kind, &entry.owner_id));
    doc.add_date(
        fields.published,
        DateTime::from_timestamp_micros(entry.published_or_fetched_at_us),
    );
    doc.add_date(
        fields.updated,
        DateTime::from_timestamp_micros(entry.updated_at_us),
    );
    doc
}

/// Drops tags and decodes the handful of entities sanitized HTML is full of.
/// Postgres's parser likewise skips tags; other entities stay as text, where
/// the tokenizer splits them into harmless words.
pub fn html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut rest = html;
    while let Some(c) = rest.chars().next() {
        if in_tag {
            if c == '>' {
                in_tag = false;
                out.push(' ');
            }
            rest = &rest[c.len_utf8()..];
            continue;
        }
        match c {
            '<' => {
                in_tag = true;
                rest = &rest[1..];
            }
            '&' => {
                const ENTITIES: [(&str, char); 7] = [
                    ("&amp;", '&'),
                    ("&lt;", '<'),
                    ("&gt;", '>'),
                    ("&quot;", '"'),
                    ("&#39;", '\''),
                    ("&apos;", '\''),
                    ("&nbsp;", ' '),
                ];
                match ENTITIES.iter().find(|(name, _)| rest.starts_with(name)) {
                    Some((name, decoded)) => {
                        out.push(*decoded);
                        rest = &rest[name.len()..];
                    }
                    None => {
                        out.push('&');
                        rest = &rest[1..];
                    }
                }
            }
            _ => {
                out.push(c);
                rest = &rest[c.len_utf8()..];
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_to_text_drops_tags_and_decodes_common_entities() {
        assert_eq!(
            html_to_text("<p>Fish &amp; chips</p><a href=\"x\">é</a>"),
            " Fish & chips  é "
        );
    }

    #[test]
    fn html_to_text_keeps_unknown_entities_as_text() {
        assert_eq!(html_to_text("a &mdash; b"), "a &mdash; b");
    }
}
