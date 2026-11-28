pub const Circle = struct {
    radius: f64,
    pub fn area(self: Circle) f64 {
        return 3.141592653589793 * self.radius * self.radius;
    }
};

pub const Square = struct {
    side: f64,
    pub fn area(self: Square) f64 {
        return self.side * self.side;
    }
};

pub const Shape = union(enum) {
    circle: Circle,
    square: Square,
    pub fn area(self: Shape) f64 {
        return switch (self) {
            .circle => |c| c.area(),
            .square => |s| s.area(),
        };
    }
};

pub fn total(shapes: []const Shape) f64 {
    var sum: f64 = 0;
    for (shapes) |shape| sum += shape.area();
    return sum;
}

pub fn circleArea(radius: f64) f64 {
    return Circle.area(.{ .radius = radius });
}
