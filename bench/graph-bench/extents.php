<?php
// Function extents for scip-php, which gives none: JSON rows [path, name line, last line], lines 1-based, for every function and
// method with a body. Run inside the indexer's container. Usage: php extents.php ROOT
$root = realpath($argv[1]);
$rows = [];
$files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS));
foreach ($files as $file) {
    $path = $file->getPathname();
    if (substr($path, -4) !== '.php' || strpos($path, $root . '/vendor/') === 0) continue;
    $tokens = token_get_all(file_get_contents($path));
    $n = count($tokens);
    $at = [];
    $line = 1;
    foreach ($tokens as $idx => $t) { $at[$idx] = $line; $line += substr_count(is_array($t) ? $t[1] : $t, "\n"); }
    for ($i = 0; $i < $n; $i++) {
        if (!is_array($tokens[$i]) || $tokens[$i][0] !== T_FUNCTION) continue;
        $before = $i - 1;
        while ($before >= 0 && is_array($tokens[$before]) && $tokens[$before][0] === T_WHITESPACE) $before--;
        if ($before >= 0 && is_array($tokens[$before]) && $tokens[$before][0] === T_USE) continue; // use function Foo\bar;
        $j = $i + 1;
        while ($j < $n && ((is_array($tokens[$j]) && $tokens[$j][0] === T_WHITESPACE) || $tokens[$j] === '&')) $j++;
        if (!is_array($tokens[$j]) || $tokens[$j][0] !== T_STRING) continue; // a closure
        $name = $tokens[$j][2];
        $paren = 0;
        for ($k = $j + 1; $k < $n; $k++) {
            $t = $tokens[$k];
            if ($t === '(') $paren++;
            elseif ($t === ')') $paren--;
            elseif ($paren === 0 && ($t === '{' || $t === ';')) break;
        }
        if ($k >= $n || $tokens[$k] === ';') continue; // an abstract or interface method has no body
        $depth = 0;
        for (; $k < $n; $k++) {
            $t = $tokens[$k];
            if ($t === '{' || (is_array($t) && ($t[0] === T_CURLY_OPEN || $t[0] === T_DOLLAR_OPEN_CURLY_BRACES))) $depth++;
            elseif ($t === '}' && --$depth === 0) break;
        }
        $end = $at[$k];
        $rows[] = [substr($path, strlen($root) + 1), $name, $tokens[$j][2], $end];
    }
}
usort($rows, fn($a, $b) => [$a[0], $a[2]] <=> [$b[0], $b[2]]);
echo json_encode(array_map(fn($r) => [$r[0], $r[2], $r[3]], $rows), JSON_UNESCAPED_SLASHES), "\n";
