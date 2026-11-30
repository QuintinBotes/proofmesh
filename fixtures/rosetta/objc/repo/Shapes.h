#import <Foundation/Foundation.h>

@protocol Shape <NSObject>
- (double)area;
@end

@interface Circle : NSObject <Shape>
@property(nonatomic, readonly) double radius;
- (instancetype)initWithRadius:(double)radius;
@end

@interface Square : NSObject <Shape>
@property(nonatomic, readonly) double side;
- (instancetype)initWithSide:(double)side;
@end

double total(NSArray<id<Shape>> *shapes);
double circleArea(double radius);
