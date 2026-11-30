(struct_specifier name: (type_identifier) @name body:(_)) @definition.struct
(function_declarator declarator: (identifier) @name) @definition.function
(type_definition declarator: (type_identifier) @name) @definition.type
(enum_specifier name: (type_identifier) @name) @definition.enum

; A category or class extension has no superclass and declares no new class.
(class_interface . (identifier) @name superclass: (_)) @definition.class
(protocol_declaration . (identifier) @name) @definition.interface
(protocol_declaration (method_declaration (identifier) @name) @definition.method)
; Methods are defined in an @implementation, which names its class without declaring it.
(class_implementation . (identifier) @name) @scope
(method_definition (identifier) @name) @definition.method

(class_interface superclass: (identifier) @inherits)
(class_interface superclass: (_) . (parameterized_arguments (type_name (type_identifier) @implements)))
(protocol_declaration (protocol_reference_list (identifier) @inherits))

(call_expression function: (identifier) @name) @reference.call
(message_expression receiver: (_) . method: (identifier) @name) @reference.call

(preproc_include path: (_) @import.module) @import
(module_import path: (_) @import.module) @import
