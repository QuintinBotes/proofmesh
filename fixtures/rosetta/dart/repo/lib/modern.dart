// Dart 3 syntax: a class modifier, a record, a pattern and an enum with members.
final class Marker {
  const Marker();
}

enum Unit {
  metre('m', 1.0),
  foot('ft', 0.3048);

  const Unit(this.symbol, this.metres);

  final String symbol;
  final double metres;

  double toMetres(double value) => value * metres;
}

(String, double) measure(String label, double value) => (label, value);

String describe((String, double) reading) {
  final (label, value) = reading;
  return switch (value) {
    0 => '$label: none',
    > 100 => '$label: large',
    _ => '$label: $value',
  };
}
