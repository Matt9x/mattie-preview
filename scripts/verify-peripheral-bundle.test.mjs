import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyPeripheralGraph } from './verify-peripheral-bundle.mjs'

const html = '<script type="module" src="/assets/peripheral.js"></script><link rel="modulepreload" href="/assets/shared.js">'
const manifest = {
  'peripheral.html': { file: 'assets/peripheral.js', imports: ['_shared.js'] },
  '_shared.js': { file: 'assets/shared.js', dynamicImports: ['_lazy.js'] },
  '_lazy.js': { file: 'assets/helper.js' },
  'index.html': { file: 'assets/main.js', imports: ['_webgl.js'] },
  '_webgl.js': { file: 'assets/arbitrary.js' },
}
const packages = { 'assets/peripheral.js': [], 'assets/shared.js': [], 'assets/helper.js': [], 'assets/arbitrary.js': ['three'] }

test('standalone peripheral traversal ignores the other entry but follows shared and dynamic imports', () => {
  assert.deepEqual(verifyPeripheralGraph(html, manifest, packages), ['assets/helper.js', 'assets/peripheral.js', 'assets/shared.js'])
  assert.throws(() => verifyPeripheralGraph(html, manifest, { ...packages, 'assets/helper.js': ['@react-three/fiber'] }), /react-three\/fiber/)
})

test('peripheral HTML cannot preload an extra script outside its checked graph', () => {
  assert.throws(() => verifyPeripheralGraph(html + '<link rel="modulepreload" href="/assets/arbitrary.js">', manifest, packages), /HTML references/)
  assert.throws(() => verifyPeripheralGraph(html, manifest, { ...packages, 'assets/helper.js': undefined }), /missing module provenance/)
})
