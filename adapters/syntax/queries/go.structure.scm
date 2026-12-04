; Appended to the package's tags query: import specs and struct embedding (FR115, FR116).
(import_spec name: (_)? @import.alias path: (_) @import.module) @import
(field_declaration_list (field_declaration !name type: [(type_identifier) (qualified_type)] @inherits.embedding))
(field_declaration_list (field_declaration !name type: (pointer_type [(type_identifier) (qualified_type)] @inherits.embedding)))
(field_declaration_list (field_declaration !name type: (generic_type type: (_) @inherits.embedding)))
; The type a method's receiver names, pointer or value, so the method is named under it (FR146).
(method_declaration receiver: (parameter_list (parameter_declaration type: [(type_identifier) @name (generic_type type: (type_identifier) @name) (pointer_type [(type_identifier) @name (generic_type type: (type_identifier) @name)])]))) @scope
; A struct and an interface are named for what they are, and only a `=` alias is a type_alias (FR146).
(type_spec name: (type_identifier) @name type: (struct_type)) @definition.struct
(type_spec name: (type_identifier) @name type: (interface_type)) @definition.interface
(type_alias name: (type_identifier) @name) @definition.type
; A package variable is visible throughout its package. Capture each name even if it shares a var spec.
(source_file (var_declaration (var_spec name: (identifier) @name @definition.go_package_variable)))
(source_file (var_declaration (var_spec_list (var_spec name: (identifier) @name @definition.go_package_variable))))
; `var _ I = &T{}`, `var _ I = T{}` and `var _ I = (*T)(nil)` assert that T implements I; the compiler holds the pair, so each is an `implements` row from T (#1013).
(var_spec name: (identifier) @_blank type: [(type_identifier) (qualified_type)] @implements value: (expression_list [(unary_expression operator: "&" operand: (composite_literal type: (type_identifier) @owner)) (composite_literal type: (type_identifier) @owner) (call_expression function: (parenthesized_expression (unary_expression operator: "*" operand: (identifier) @owner)) arguments: (argument_list (nil)))]) (#eq? @_blank "_"))
