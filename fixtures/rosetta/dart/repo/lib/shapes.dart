import 'dart:math';

abstract class Shape {
  double area();
}

class Circle implements Shape {
  final double radius;
  Circle(this.radius);

  @override
  double area() => pi * radius * radius;
}

class Square implements Shape {
  final double side;
  Square(this.side);

  @override
  double area() => side * side;
}

double total(List<Shape> shapes) {
  var sum = 0.0;
  for (final shape in shapes) {
    sum += shape.area();
  }
  return sum;
}

double circleArea(double radius) => Circle(radius).area();
