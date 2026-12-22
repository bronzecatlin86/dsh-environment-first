# Property test examples

Use a property test when one invariant should hold for many inputs, after you already have a regression test for the observed failure. Keep the property small and derived from the code's contract, not from its implementation.

## JavaScript / TypeScript

```js
// test/merge.test.mjs — node:test + fast-check (npm i -D fast-check)
import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

test('merge keeps every element', () => {
  fc.assert(fc.property(fc.array(fc.integer()), fc.array(fc.integer()), (a, b) => {
    const merged = merge(a, b)
    assert.equal(merged.length, a.length + b.length)
  }))
})
```

With vitest, replace `node:test` with `import { test } from 'vitest'` and keep the same body.

## Python

```python
# tests/test_sort.py — pytest + Hypothesis (pip install pytest hypothesis)
from hypothesis import given, strategies as st

@given(st.lists(st.integers()))
def test_sort_is_idempotent(xs):
    assert sorted(sorted(xs)) == sorted(xs)
```

## Rules of thumb

- Add a deterministic regression test for every concrete failure Hypothesis or fast-check finds.
- Do not replace readable examples: a property complements examples.
- Keep the generator domain valid (for example, only positive integers when the function forbids zero).
- Pin the seed or add the shrunk example to a regression test so the failure stays reproducible.
- If the invariant is stable and valuable and the domain warrants it, consider a formal model next (TLA+ for protocols, Lean for proofs). Do not start there.
