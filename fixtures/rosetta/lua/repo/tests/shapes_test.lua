local shapes = require "shapes"

local function totalOfTwo()
  local circle = setmetatable({ radius = 1 }, { __index = shapes.Circle })
  local square = setmetatable({ side = 2 }, { __index = shapes.Square })
  assert(shapes.total({ circle, square }) == math.pi + 4)
end

totalOfTwo()
