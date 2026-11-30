/// Multiplies two numbers. See [`scale`] for the slice form.
pub fn times(a: i64, b: i64) -> i64 {
    a * b
}

/// Scales every element by a factor.
#[deprecated(since = "0.2.0", note = "use times")]
pub fn scale(v: &mut [i64], f: i64) {
    for x in v.iter_mut() {
        *x = times(*x, f);
    }
}
