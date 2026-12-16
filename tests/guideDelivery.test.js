'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { orderFor, guideMessage, createQueue, checkPdf } = require('../services/guideDelivery');
function purchase(quiz, price, extra = {}) {
  return { id:'pi_demo1234', currency:'eur', status:'succeeded', amount_received:Math.round(100*Number(price)),
    receipt_email:'one@example.org', metadata:{quiz,arch:'4',selected_price:price, ...extra} };
}
test('Only original paid plans and a distinct second guide', () => {
  for (const [quiz,prices] of Object.entries({lin:['5','9','13','17.67'],str:['1.59','3.59','7.59']})) {
    for (const price of prices) assert.equal(orderFor(purchase(quiz,price)).quiz,quiz);
    assert.equal(orderFor(purchase(quiz,'2.99',{product:'second_guide',parent_pi:'pi_first'})).quiz,quiz);
  }
  for(const price of ['1.59','3.59','7.59','17.67']) {
    assert.equal(orderFor(purchase('',price,{calculation_id:'cmp_test_1234'})).quiz,'couple');
  }
  const pi = purchase('lin','5');
  for(const p of [{...pi,status:'processing'}, {...pi,invoice:'in_123'}, {...pi,amount_received:1},
    {...pi,receipt_email:'one@example.org,two@example.org'}, {...pi,receipt_email:'a@b.it\ncc:c@d.it'},
    purchase('str','9'), purchase('lin','5',{arch:10}), purchase('unknown','5'),purchase('str','2.99'),
    purchase('','1.59',{product:'report_blocks',calculation_id:'cmp_test'})]) assert.equal(orderFor(p),undefined);
});
test('A receipt address wins over stale metadata',()=>{
  assert.equal(orderFor(purchase('lin','5',{email:'old@example.org'})).email,'one@example.org');
});
test('Retry only transient errors, survive restart, deduplicate concurrent notifications',async()=>{
  const db=new Database(':memory:');
  let calls=0, clock=100;
  const deliver=async()=>{ if (++calls===1) throw {responseCode:451}; };
  const q=createQueue(db,deliver,()=>clock);
  const pi=purchase('lin','5');
  assert.equal(q.enqueue(pi),true);
  assert.equal(q.enqueue(pi),false);
  await Promise.all([q.flush(),q.flush()]);
  await q.flush(); assert.equal(calls,1);
  clock+=30001;
  const restart=createQueue(db,deliver,()=>clock);
  await restart.flush();
  assert.equal(calls,2); assert.equal(restart.enqueue(pi),false);
  assert.deepEqual(db.prepare('SELECT state,payload FROM pdf_outbox').get(),{state:'sent',payload:null});
  const bad=createQueue(db,async()=>{throw {responseCode:550};},()=>clock);
  bad.enqueue({...pi,id:'pi_another'});
  await bad.flush();
  assert.equal(db.prepare("SELECT state FROM pdf_outbox WHERE id='pi_another'").get().state,'failed');
  db.close();
});
test('One consultation email for two confirmation paths',()=>{
  const db=new Database(':memory:');
  const q=createQueue(db,async()=>{});
  const pi=purchase('','1.59',{calculation_id:'cmp_123'});
  assert.equal(q.enqueue(pi),true);
  assert.equal(q.hasCouple('cmp_123'),true);
  assert.equal(q.enqueue({...pi,id:'pi_repeat1234'}),false);
  db.close();
});
test('Reject error pages, incorrect PDF and redirects',async()=>{
  const job=orderFor(purchase('str','1.59'));
  assert.throws(()=>checkPdf(Buffer.from('Not a PDF')));
  for (const response of [new Response('error',{status:503}),new Response('<html>error</html>'),
    new Response('%PDF-not ours\n%%EOF',{headers:{'Content-Type':'application/pdf'}})]) {
    await assert.rejects(guideMessage(job,async(url,opts)=>{
      assert.equal(url.origin,'https://www.lignaggio.it');
      assert.equal(url.pathname,'/quiz-strega/download.php');
      assert.equal(url.searchParams.get('arch'),'4');
      assert.equal(opts.redirect,'error');
      return response;
    }),/PDF|checksum/);
  }
});
