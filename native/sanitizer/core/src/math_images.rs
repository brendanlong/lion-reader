//! Math that a feed ships as an image of its TeX, rendered as MathML instead.
//!
//! ForumMagnum sites (LessWrong, the Alignment Forum, the EA Forum) put each
//! formula in their RSS as `<img src="…/api/mathImage?tex=…&display=0">`: a
//! black-on-transparent PNG that is invisible in dark mode, and that the
//! reader lays out as a block, breaking the line mid-sentence. The TeX is
//! right there in the URL, so it is rendered to MathML and fed back through
//! the allow-list pass in the image's place, like MathJax containers.
//!
//! Recognized by the URL's path and `tex` parameter, not its host, so every
//! ForumMagnum instance (and a relative `src`) is covered.

use std::sync::LazyLock;

use html5ever::Attribute;
use lion_reader_tex::tex_to_mathml;
use url::Url;

const MATH_IMAGE_PATH: &str = "/api/mathImage";

static BASE: LazyLock<Url> =
    LazyLock::new(|| Url::parse("https://base.invalid/").expect("valid base URL"));

/// The MathML for an `<img>` that is a math image, or `None` for any other.
pub fn math_image_to_mathml(attrs: &[Attribute]) -> Option<String> {
    let src = attrs.iter().find(|a| &*a.name.local == "src")?;
    let url = Url::options()
        .base_url(Some(&BASE))
        .parse(&src.value)
        .ok()?;
    if url.path() != MATH_IMAGE_PATH {
        return None;
    }
    let mut tex = None;
    let mut display = false;
    for (name, value) in url.query_pairs() {
        match &*name {
            "tex" => tex = Some(value),
            "display" => display = value == "1",
            _ => {}
        }
    }
    Some(tex_to_mathml(&tex?, display))
}
