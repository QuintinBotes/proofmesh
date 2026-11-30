import 'dart:math';

import 'package:shapes/shapes.dart';
import 'package:test/test.dart';

void main() {
  test('totals two shapes', () {
    expect(total([Circle(1), Square(2)]), closeTo(pi + 4, 1e-9));
  });
}
