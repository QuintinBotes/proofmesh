(call target: (identifier) @_def (arguments . (alias) @name) (#any-of? @_def "defmodule" "defprotocol")) @definition.module
(call target: (identifier) @_def
  (arguments . [(identifier) @name (call target: (identifier) @name) (binary_operator left: (call target: (identifier) @name) operator: "when")])
  (#any-of? @_def "def" "defp" "defmacro" "defmacrop" "defdelegate" "defguard" "defguardp")) @definition.function
; An ExUnit test is named by its description.
(call target: (identifier) @_test (arguments . (string . (quoted_content) @name .)) (#eq? @_test "test")) @definition.function

(unary_operator operator: "@" operand: (call target: (identifier) @_attr (arguments . (alias) @implements)) (#eq? @_attr "behaviour"))

; Definition heads, module attributes and special forms are dropped in main.ts or here.
(call target: (identifier) @name
  (#not-any-of? @name "def" "defp" "defmacro" "defmacrop" "defdelegate" "defguard" "defguardp" "defmodule" "defprotocol" "defimpl" "defstruct" "defexception" "defoverridable" "alias" "import" "require" "use" "case" "cond" "for" "if" "unless" "with" "try" "receive" "quote" "unquote" "unquote_splicing" "raise" "reraise" "throw" "super" "fn")) @reference.call
(call target: (dot right: (identifier) @name)) @reference.call

; The only option whose value is a module is `as:`.
(call target: (identifier) @_directive (arguments . (alias) @import.module (keywords (pair value: (alias) @import.alias))?)
  (#any-of? @_directive "alias" "import" "require" "use")) @import
