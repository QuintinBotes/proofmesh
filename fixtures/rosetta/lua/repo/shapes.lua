local Shape = {}
function Shape:area()
  error("shape has no area")
end

local Circle = {}
function Circle:area()
  return math.pi * self.radius ^ 2
end

local Square = {}
function Square:area()
  return self.side ^ 2
end

local function total(shapes)
  local sum = 0
  for _, shape in ipairs(shapes) do sum = sum + shape:area() end
  return sum
end

local function circleArea(radius)
  return Circle.area({ radius = radius })
end

return { Shape = Shape, Circle = Circle, Square = Square, total = total, circleArea = circleArea }
