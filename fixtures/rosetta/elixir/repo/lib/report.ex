defmodule Report do
  import Shapes, only: [total: 1]

  def report(items), do: total(items)
end
