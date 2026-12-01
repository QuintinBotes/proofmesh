(method name: (_) @name) @definition.method
(singleton_method name: (_) @name) @definition.method
(class name: [(constant) @name (scope_resolution name: (_) @name)]) @definition.class
(module name: [(constant) @name (scope_resolution name: (_) @name)]) @definition.module
(call method: (identifier) @name) @reference.call
; Imports and heritage (FR221, FR222): require and require_relative of a string, the superclass, and include inside a class or module.
(call !receiver method: (identifier) @_m arguments: (argument_list . (string) @import.module) (#any-of? @_m "require" "require_relative")) @import
(class superclass: (superclass [(constant) (scope_resolution)] @inherits))
; include and prepend inside a class or module, also under an if or unless, which is conditional.
(class body: (body_statement (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend"))))
(class body: (body_statement (if_modifier body: (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend"))) @conditional))
(class body: (body_statement (unless_modifier body: (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend"))) @conditional))
(class body: (body_statement (if consequence: (then (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend")))) @conditional))
(class body: (body_statement (unless consequence: (then (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend")))) @conditional))
(module body: (body_statement (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend"))))
(module body: (body_statement (if_modifier body: (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend"))) @conditional))
(module body: (body_statement (unless_modifier body: (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend"))) @conditional))
(module body: (body_statement (if consequence: (then (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend")))) @conditional))
(module body: (body_statement (unless consequence: (then (call !receiver method: (identifier) @_m arguments: (argument_list [(constant) (scope_resolution)] @inherits.include) (#any-of? @_m "include" "prepend")))) @conditional))
; attr_reader, attr_writer and attr_accessor define a method for each symbol they name, declared at that symbol.
(call !receiver method: (identifier) @_m arguments: (argument_list (simple_symbol) @name @definition.method) (#any-of? @_m "attr_reader" "attr_writer" "attr_accessor"))
; `autoload :Base, 'rack/protection/base'` requires that file when the constant is first used, so it reaches the file as a require does.
(call !receiver method: (identifier) @_m arguments: (argument_list (simple_symbol) . (string) @import.module) (#eq? @_m "autoload")) @import
