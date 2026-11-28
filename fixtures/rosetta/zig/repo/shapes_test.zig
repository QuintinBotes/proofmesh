const std = @import("std");
const shapes = @import("shapes.zig");

test "totalOfTwo" {
    const items = [_]shapes.Shape{ .{ .circle = .{ .radius = 1 } }, .{ .square = .{ .side = 2 } } };
    try std.testing.expectApproxEqAbs(@as(f64, 7.141592653589793), shapes.total(&items), 0.000001);
}
