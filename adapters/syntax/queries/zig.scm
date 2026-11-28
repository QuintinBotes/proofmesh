(function_declaration name: (identifier) @name) @definition.function

[(struct_declaration (function_declaration name: (identifier) @name) @definition.method)
 (union_declaration (function_declaration name: (identifier) @name) @definition.method)
 (enum_declaration (function_declaration name: (identifier) @name) @definition.method)
 (opaque_declaration (function_declaration name: (identifier) @name) @definition.method)]

(variable_declaration "const" (identifier) @name "=" (struct_declaration)) @definition.struct
(variable_declaration "const" (identifier) @name "=" (union_declaration)) @definition.struct
(variable_declaration "const" (identifier) @name "=" (enum_declaration)) @definition.enum
(variable_declaration "const" (identifier) @name "=" (opaque_declaration)) @definition.type
(test_declaration (string . (string_content) @name .)) @definition.function
(test_declaration (identifier) @name) @definition.function

(call_expression function: (identifier) @name) @reference.call
(call_expression function: (field_expression member: (identifier) @name)) @reference.call
(builtin_function (builtin_identifier) @_builtin
  (arguments . (string . (string_content) @import.module .) .)
  (#eq? @_builtin "@import")) @import
