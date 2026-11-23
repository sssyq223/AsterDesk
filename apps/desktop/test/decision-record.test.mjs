import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { isDecisionMessage, readDecisionRecord } = await import('../src/lib/decision-record.ts');
const questions = [{ question: 'Which shirt?', options: ['A', 'B'], optionDetails: [{ option: 'A', description: 'Verified source, stock unknown', imageUrl: 'https://example.com/a.png', sourceUrl: 'https://example.com/a' }] }];
const row = (answers = [['A']]) => ({ id: 'tool-1', toolCallId: 'tool-1', role: 'tool', toolName: 'asktool', toolStatus: 'success', status: 'complete', content: '', toolResult: { details: { questions: structuredClone(questions), answers } } });
test('persisted JSON roundtrip restores originals and uses durable call identity', () => {
 const source = row(); const record = readDecisionRecord(JSON.parse(JSON.stringify(source)));
 assert.equal(record.request.requestId, 'tool-1'); assert.deepEqual(record.request.questions, questions);
 assert.deepEqual(record.answers, [['A']]); assert.equal(record.status, 'answered');
 record.answers[0].push('B'); record.request.questions[0].options.push('C');
 assert.deepEqual(source.toolResult.details.answers, [['A']]); assert.deepEqual(source.toolResult.details.questions[0].options, ['A','B']);
});
test('multi-question, multi-select, custom and skipped responses are preserved', () => {
 const source = row([['A', 'B', 'Custom wording'], null]);
 source.toolResult.details.questions.push({question:'When?',options:['Now','Later']});
 const record=readDecisionRecord(source); assert.equal(record.status,'answered');
 assert.deepEqual(record.answers,[['A','B','Custom wording'],null]);
});
test('all-null legacy results do not claim deliberate rejection', () => {
 const record=readDecisionRecord(row([null]));assert.equal(record.status,'unanswered');assert.deepEqual(record.answers,[null]);
});
test('pending, unrelated, malformed and display-truncated rows never fabricate an answer', () => {
 assert.equal(isDecisionMessage({...row(),toolStatus:'running'}),false);
 assert.equal(isDecisionMessage({...row(),role:'assistant'}),false);
 assert.equal(isDecisionMessage({...row(),toolName:'Bash'}),false);
 assert.equal(readDecisionRecord({...row(),displayTruncated:true}),null);
 for(const answers of [[],[['A'],null],[['A',4]],[[]],['A'],[{}]])assert.equal(readDecisionRecord(row(answers)),null);
 const missing=row();delete missing.toolResult.details.answers;assert.equal(readDecisionRecord(missing),null);
 const invalid=row();invalid.toolResult.details.questions[0].options=[4];assert.equal(readDecisionRecord(invalid),null);
});
test('error or abort uses original arguments but never trusts answers as a completed decision', () => {
 const failed={...row(),toolStatus:'error',toolResult:{isError:true},toolArgs:{questions}};
 assert.deepEqual(readDecisionRecord(failed),{request:{requestId:'tool-1',questions},answers:null,status:'interrupted'});
 assert.equal(readDecisionRecord({...row(),status:'aborted'}).status,'interrupted');
});
test('unsafe metadata is discarded, plain originals remain readable and inert', () => {
 const bad=row();bad.toolResult.details.questions[0].optionDetails[0].imageUrl='file:///C:/private.png';
 const record=readDecisionRecord(bad);assert.equal(record.request.questions[0].optionDetails,undefined);assert.deepEqual(record.answers,[['A']]);
});
test('supports stored JSON result envelopes and lossless oversized payloads only after exact detail', () => {
 const source=row();source.toolResult.details.questions[0].question='Long question '.repeat(500);
 source.toolResult=JSON.stringify(source.toolResult);
 assert.equal(readDecisionRecord({...source,displayTruncated:true}),null);
 const record=readDecisionRecord(source);assert.equal(record.request.questions[0].question,'Long question '.repeat(500));assert.deepEqual(record.answers,[['A']]);
 const contentOnly={...source,content:source.toolResult};delete contentOnly.toolResult;assert.deepEqual(readDecisionRecord(contentOnly),record);
});
