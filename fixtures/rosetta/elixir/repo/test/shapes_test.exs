defmodule ShapesTest do
  use ExUnit.Case

  test "totals two shapes" do
    assert_in_delta Shapes.total([%Circle{radius: 1}, %Square{side: 2}]), :math.pi() + 4, 1.0e-9
  end
end
