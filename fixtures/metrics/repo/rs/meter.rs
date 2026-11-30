pub struct Meter {
    reading: u32,
}

impl Meter {
    pub fn advance(&mut self, by: u32, cap: Option<u32>) -> u32 {
        let next = self.reading + by;
        if let Some(limit) = cap {
            if next > limit && by > 0 {
                return limit;
            }
        }
        let band = match next {
            0 => "zero",
            1..=9 => "low",
            _ => "high",
        };
        for _ in 0..band.len() {
            self.reading += 1;
        }
        self.reading
    }
}
