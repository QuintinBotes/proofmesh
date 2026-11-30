#import <XCTest/XCTest.h>
#import "Shapes.h"

@interface ShapesTests : XCTestCase
@end

@implementation ShapesTests
- (void)testTotalOfTwo {
  NSArray *shapes = @[ [[Circle alloc] initWithRadius:1], [[Square alloc] initWithSide:2] ];
  XCTAssertEqualWithAccuracy(total(shapes), M_PI + 4, 1e-9);
}
@end
