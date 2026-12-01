# Import edges for scip-ruby, which records no occurrence for a required file, from Ruby's own parser and Ruby's own require resolution.
# JSON rows [importing file, imported file], paths relative to ROOT, sorted. Nothing the repository holds is run: Prism reads each file's
# syntax, and `$LOAD_PATH.resolve_feature_path` (a core method that searches the load path for a feature and loads nothing) finds the file.
# An import is a `require`, `require_relative` or `autoload` call with no receiver whose path argument is a plain string; a path built
# at run time (`File.join(...)`, interpolation) is not evaluated, because that needs the program running.
# The load path is the one Bundler gives a monorepo (`gemspec` in the Gemfile): the `lib` directory of every gemspec in the tree (a gemspec's
# default `require_paths`), in path order, and a file under a `spec/` directory also sees that directory, as RSpec's default `-I spec` gives it;
# the standard library and gems outside the repository resolve to files outside it and are dropped.
# Run inside the indexer's container. Usage: ruby --disable-gems imports.rb ROOT
require "json"
require "prism"
root = File.expand_path(ARGV[0])
Dir.chdir(root)
libs = Dir.glob("**/*.gemspec", base: root).sort.map { |spec| File.join(root, File.dirname(spec), "lib") }.select { |dir| File.directory?(dir) }
LOADERS = { require: 0, require_relative: 0, autoload: 1 }.freeze
edges = {}
Dir.glob("**/*.rb", base: root).sort.each do |path|
  spec = path[%r{\A(?:.*?/)?spec(?=/)}]
  $LOAD_PATH.replace(spec ? [*libs, File.join(root, spec)] : libs)
  walk = lambda do |node|
    if node.is_a?(Prism::CallNode) && node.receiver.nil? && LOADERS.key?(node.name)
      arg = node.arguments&.arguments&.[](LOADERS[node.name])
      if arg.is_a?(Prism::StringNode)
        found =
          if node.name == :require_relative
            file = File.expand_path(arg.unescaped, File.dirname(File.join(root, path)))
            [file, "#{file}.rb"].find { |f| File.file?(f) && f.end_with?(".rb") }
          else
            kind, file = $LOAD_PATH.resolve_feature_path(arg.unescaped)
            file if kind == :rb
          end
        edges[[path, found.delete_prefix("#{root}/")]] = true if found&.start_with?("#{root}/") && found != File.join(root, path)
      end
    end
    node.compact_child_nodes.each { |child| walk.call(child) }
  end
  walk.call(Prism.parse_file(File.join(root, path)).value)
end
puts JSON.generate(edges.keys.sort)
