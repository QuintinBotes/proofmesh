(function_declaration name: (identifier) @name) @definition.function
(function_declaration name: (dot_index_expression field: (identifier) @name)) @definition.function
(function_declaration name: (method_index_expression method: (identifier) @name)) @definition.method
(assignment_statement
  (variable_list . name: [(identifier) @name (dot_index_expression field: (identifier) @name)] .)
  (expression_list . value: (function_definition) .)) @definition.function
(field name: (identifier) @name value: (function_definition)) @definition.function
(variable_declaration
  (assignment_statement (variable_list . name: (identifier) @name .)
    (expression_list . value: (table_constructor) .))) @definition.module

(function_call name: [(identifier) @name
  (dot_index_expression field: (identifier) @name)
  (method_index_expression method: (identifier) @name)]) @reference.call
(function_call name: (identifier) @_loader
  arguments: (arguments . (string content: (string_content) @import.module) .)
  (#eq? @_loader "require")) @import
