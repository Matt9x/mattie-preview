import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createMemoryStore } from './memoryStore.mjs'

test('seeds five memory files and reads disk edits, rejects malformed courses, and bounds prompts', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'mattie-memory-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const memory = await createMemoryStore(dir)
  const folder = path.join(dir,'memory')
  assert.deepEqual((await readdir(folder)).sort(),['courses.json','decisions.md','profile.md','rules.md','timetable.json'])
  assert.deepEqual((await memory.read()).courses,[])
  await assert.rejects(memory.write('courses',[{code:'CS101'}]), {status:400})
  const course = {code:'CS101',name:'Operating Systems',lmsSource:'manual',workspaceRoot:dir,
    defaultWorkflowId:'coursework-lab-pipeline',defaultTarget:'local',keywords:['scheduler']}
  await memory.write('courses',[course])
  await memory.write('decisions','# Decisions\n' + 'Old\n'.repeat(500) + 'Prefer reproducible tests\n')
  await writeFile(path.join(folder,'profile.md'),'# Profile\nUse a concise briefing')
  const actual = await createMemoryStore(dir)
  assert.deepEqual((await actual.read()).courses,[course])
  assert.match(await readFile(path.join(folder,'courses.json'),'utf8'),/Operating Systems/)
  const prompt = await actual.buildMemoryContext({course:'CS101',topic:'scheduler',maxChars:500})
  assert.ok(prompt.length<=500)
  assert.match(prompt,/Operating Systems/)
  assert.match(prompt,/Prefer reproducible tests/)
  assert.match(prompt,/Use a concise briefing/)
  assert.deepEqual((await readdir(folder)).sort(),['courses.json','decisions.md','profile.md','rules.md','timetable.json'])
})
