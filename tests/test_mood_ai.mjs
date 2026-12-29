import assert from 'node:assert/strict';
import {melPatch,excerpts,moodTags,PATCH} from '../web/mood-ai-core.mjs';
const tone=Float32Array.from({length:512},(_,i)=>Math.sin(2*Math.PI*440*i/16000));
const mel=melPatch(tone);
assert.equal(mel.length,128*96);
// Reference Essentia TensorflowInputMusiCNN numerical fixture.
for(const [i,v] of [[0,.00030079432],[12,5.9821696],[13,6.6912212],[14,6.2768741],[19,.35435307]])assert.ok(Math.abs(mel[i]-v)<.00001);
assert.ok(melPatch(new Float32Array(PATCH)).every(v=>v===0));
assert.equal(excerpts(new Float32Array(16000*40)).length,3);
assert.deepEqual(moodTags({sad:.9,happy:.2,relaxed:.1,aggressive:.2,party:.85}),['Sad','Hype']);
assert.deepEqual(moodTags({sad:.2,happy:.2,relaxed:.35,aggressive:.1,party:.3}),[]);
assert.deepEqual(moodTags({sad:.1,happy:.9,relaxed:.1,aggressive:.1,party:.3}),[]);
assert.deepEqual(moodTags({sad:.1,happy:.2,relaxed:.61,aggressive:.1,party:.5}),['Chill']);
assert.deepEqual(moodTags({sad:.1,happy:.2,relaxed:.82,aggressive:.1,party:.2}),['Calm']);
assert.deepEqual(moodTags({sad:.1,happy:.2,relaxed:.1,aggressive:.1,party:.2,love:.35,romantic:.08}),['Love']);
assert.deepEqual(moodTags({sad:.1,happy:.2,relaxed:.1,aggressive:.1,party:.2,love:.23,romantic:.01}),[]);
console.log('Mood AI preprocessing and seven-category tag tests passed');
