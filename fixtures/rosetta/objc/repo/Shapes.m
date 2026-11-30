#import "Shapes.h"

@implementation Circle
- (instancetype)initWithRadius:(double)radius {
  if ((self = [super init])) _radius = radius;
  return self;
}

- (double)area {
  return M_PI * self.radius * self.radius;
}
@end

@implementation Square
- (instancetype)initWithSide:(double)side {
  if ((self = [super init])) _side = side;
  return self;
}

- (double)area {
  return self.side * self.side;
}
@end

double total(NSArray<id<Shape>> *shapes) {
  double sum = 0;
  for (id<Shape> shape in shapes) sum += [shape area];
  return sum;
}

double circleArea(double radius) {
  return [[[Circle alloc] initWithRadius:radius] area];
}
