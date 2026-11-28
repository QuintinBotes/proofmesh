local shapes = require("shapes")

local function report(items)
  return shapes.total(items)
end

return { report = report }
