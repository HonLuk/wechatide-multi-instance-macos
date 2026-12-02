import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inspectMiniCodeRuntimeBuffer,
  patchMiniCodeRuntimeBuffer,
} from '../scripts/minicode-runtime.mjs'

function fixture() {
  return Buffer.from(
    'minicode server started;'
    + 'this.currentPort=32123;'
    + 'this.currentPort=32123;'
    + 'this.currentPort=33233;'
    + 'if(32123===this.currentPort){}',
    'latin1',
  )
}

test('patchMiniCodeRuntimeBuffer keeps byte length and replaces all ports', () => {
  const input = fixture()
  const output = patchMiniCodeRuntimeBuffer(input, '32124', '33234')
  const text = output.toString('latin1')
  assert.equal(output.length, input.length)
  assert.equal(text.includes('this.currentPort=32123'), false)
  assert.equal(text.includes('this.currentPort=33233'), false)
  assert.equal(text.includes('this.currentPort=32124'), true)
  assert.equal(text.includes('this.currentPort=33234'), true)
  assert.equal(text.includes('32124===this.currentPort'), true)
  assert.deepEqual(inspectMiniCodeRuntimeBuffer(output), {
    mainPorts: ['this.currentPort=32124', 'this.currentPort=33234'],
    hasMainCondition: false,
    hasMarker: true,
  })
})

test('patchMiniCodeRuntimeBuffer refuses an unknown structure', () => {
  assert.throws(
    () => patchMiniCodeRuntimeBuffer(Buffer.from('unknown'), '32124', '33234'),
    /代码结构与预期不同/,
  )
})
