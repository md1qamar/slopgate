import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../src/config.js';
import { analyzePythonFile } from '../src/py-analyzer.js';

describe('Python Structural Analyzer', () => {
  it('detects bare except, pass swallows, stubs, debuggers, and unused imports', () => {
    const pyCode = `import os
import json

# Initialize items
items = []

def unimplemented():
    raise NotImplementedError()

def stub_fn():
    pass

def risky(raw):
    # type: ignore
    try:
        breakpoint()
        print("debug")
        return json.loads(raw)
        items.append("never")
    except:
        pass
`;
    const res = analyzePythonFile('app/worker.py', pyCode, DEFAULT_CONFIG);
    const ids = res.findings.map((f) => f.ruleId);

    assert.ok(ids.includes('SLOP-004'));
    assert.ok(ids.includes('SLOP-013'));
    assert.ok(ids.includes('SLOP-020'));
    assert.ok(ids.includes('SLOP-022'));
    assert.ok(ids.includes('SLOP-030'));
    assert.ok(ids.includes('SLOP-032'));
    assert.ok(ids.includes('SLOP-033'));
    assert.ok(ids.includes('SLOP-040'));
    assert.ok(ids.includes('SLOP-041'));
  });

  it('does not treat # inside triple-quoted strings as comments and respects scoped type ignores', () => {
    const pyCode = `from abc import abstractmethod

DOC = """
# Initialize items
# type: ignore
"""

@abstractmethod
def contract(x: int) -> int:  # type: ignore[empty-body]
    pass
`;
    const res = analyzePythonFile('app/iface.py', pyCode, DEFAULT_CONFIG);
    assert.equal(res.findings.length, 0);
  });
});
