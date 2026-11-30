(class_definition name: (identifier) @name) @definition.class
(mixin_declaration . (identifier) @name) @definition.class
(enum_declaration name: (identifier) @name) @definition.enum
(extension_declaration name: (identifier) @name) @definition.class
; A body is the signature's next sibling, read in main.ts.
(class_body (method_signature (function_signature name: (identifier) @name)) @definition.method)
(extension_body (method_signature (function_signature name: (identifier) @name)) @definition.method)
(class_body (declaration (function_signature name: (identifier) @name)) @definition.method)
(program (function_signature name: (identifier) @name) @definition.function)
; A package:test block is named by its description.
(expression_statement (identifier) @_test . (selector (argument_part (arguments . (argument (string_literal) @name))))
  (#any-of? @_test "test" "testWidgets")) @definition.function

(superclass . (type_identifier) @inherits)
(superclass (mixins (type_identifier) @inherits))
(interfaces (type_identifier) @implements)

(_ (identifier) @name . (selector (argument_part)) @reference.call)
(_ (selector [(unconditional_assignable_selector (identifier) @name) (conditional_assignable_selector (identifier) @name)]) . (selector (argument_part)) @reference.call)

(import_or_export (library_import (import_specification (configurable_uri (uri (string_literal) @import.module)) (identifier)? @import.alias))) @import
