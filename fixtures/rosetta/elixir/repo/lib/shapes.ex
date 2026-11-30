defmodule Shape do
  @callback area(struct()) :: float()

  def area(%module{} = shape), do: module.area(shape)
end

defmodule Circle do
  @behaviour Shape
  defstruct [:radius]

  @impl Shape
  def area(%Circle{radius: radius}), do: :math.pi() * radius * radius
end

defmodule Square do
  @behaviour Shape
  defstruct [:side]

  @impl Shape
  def area(%Square{side: side}), do: side * side
end

defmodule Shapes do
  def total(shapes), do: Enum.reduce(shapes, 0, fn shape, sum -> sum + Shape.area(shape) end)

  def circle_area(radius), do: Circle.area(%Circle{radius: radius})
end
