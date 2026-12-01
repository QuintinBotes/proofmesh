; Appended to the package's tags query, which finds no call: includes and call sites (FR231, FR233). A call with no written name, `(*fp)(x)`, has no callee to record.
(preproc_include path: [(system_lib_string) (string_literal)] @import.module) @import
(call_expression function: (identifier) @name) @reference.call
(call_expression function: (field_expression field: (field_identifier) @name)) @reference.call
; A function whose return type is followed by a macro the grammar cannot read (`int CJSON_CDECL main(void)`) parses with its name as the type and the parameters as a parenthesized declarator: a body after a bare declarator can only be that.
(function_definition type: (type_identifier) @name declarator: (parenthesized_declarator)) @definition.function
