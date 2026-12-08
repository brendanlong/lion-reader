//! SPIKE: times the html5ever tokenizer alone, the streaming pass and the
//! lol_html pass on one file: `cargo run --release -p lion-reader-sanitizer-core --example stream_bench -- page.html`
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use lion_reader_sanitizer_core::stream::{sanitize_streaming, Nesting};
use std::cell::Cell;
struct Null(Cell<usize>);
impl TokenSink for Null {
    type Handle = ();
    fn process_token(&self, t: Token, _: u64) -> TokenSinkResult<()> {
        if let Token::TagToken(_) = t {
            self.0.set(self.0.get() + 1)
        }
        TokenSinkResult::Continue
    }
}
fn main() {
    let html = std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap();
    let n = 40;
    let t = std::time::Instant::now();
    for _ in 0..n {
        let tok = Tokenizer::new(Null(Cell::new(0)), TokenizerOpts::default());
        let q = BufferQueue::default();
        q.push_back(StrTendril::from_slice(&html));
        let _ = tok.feed(&q);
        tok.end();
    }
    println!(
        "tokenize only: {:.3} ms",
        t.elapsed().as_secs_f64() * 1000.0 / n as f64
    );
    let t = std::time::Instant::now();
    for _ in 0..n {
        std::hint::black_box(sanitize_streaming(&html, Nesting::Browser));
    }
    println!(
        "streaming:     {:.3} ms",
        t.elapsed().as_secs_f64() * 1000.0 / n as f64
    );
    let t = std::time::Instant::now();
    for _ in 0..n {
        std::hint::black_box(
            lion_reader_sanitizer_core::sanitize::sanitize_html_pass(&html).unwrap(),
        );
    }
    println!(
        "lol_html pass: {:.3} ms",
        t.elapsed().as_secs_f64() * 1000.0 / n as f64
    );
}
