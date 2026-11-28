const shapes = @import("shapes.zig");

pub fn report(items: []const shapes.Shape) f64 {
    return shapes.total(items);
}
