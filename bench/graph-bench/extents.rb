# Method extents for scip-ruby, which gives none: JSON rows [path, name line, last line], lines 1-based.
# Run inside the indexer's container. Usage: ruby extents.rb ROOT
require "json"
require "prism"
root = File.expand_path(ARGV[0])
rows = []
Dir.glob("**/*.rb", base: root).sort.each do |path|
  walk = lambda do |node|
    rows << [path, node.name_loc.start_line, node.location.end_line] if node.is_a?(Prism::DefNode)
    node.compact_child_nodes.each { |child| walk.call(child) }
  end
  walk.call(Prism.parse_file(File.join(root, path)).value)
end
puts JSON.generate(rows)
