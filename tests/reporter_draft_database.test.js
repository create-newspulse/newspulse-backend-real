const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openEditorialFixture } = require('./helpers/communityEditorialDb');

test('Owner-only working drafts on an owned disposable replica', { skip: !process.env.NP5B_FIXTURE_URI }, async t => {
  const f = await openEditorialFixture(t);
  const { Story, News, Article, portal, check, contact } = f;
  const url = `${portal}/submissions`, key = randomUUID();
  const network = '/api/admin/community-reporter/network';
  const form = { action: 'draft', headline: 'Private working title' };
  const create = (body, k = key) => f.request('post', url, 'owner', body).set('Idempotency-Key', k);
  const count = () => Story.collection.countDocuments();
  let id;

  await t.test('concurrent first saves and an identical retry give one durable owner reference', async () => {
    const replies = await Promise.all(Array.from({ length: 4 }, () => create(form)));
    assert.deepEqual(replies.map(r => r.status).sort(), [200,200,200,201]);
    assert.equal(replies.filter(r => r.body.created === true).length, 1);
    id = replies[0].body.item.id;
    assert.match(id, /^[a-f\d]{24}$/);
    for (const { body } of replies) {
      assert.equal(body.ok, true); assert.equal(body.item.id, id); assert.equal(body.item.reviewStatus, 'DRAFT');
      assert.equal(body.item.story, ''); assert.equal(body.item.canEdit, true);
      assert.equal(body.item.publicUrl, null); assert.deepEqual(body.item.editions, []);
      assert.equal(body.item.draftCreateProof, undefined);
    }
    assert.equal((await create({headline:form.headline,action:'draft'})).status, 200);
    const own = await check('get', `${url}/${id}`, 200, 'owner');
    assert.equal(own.item.id, id); assert.equal(own.item.headline, form.headline);
    assert.equal((await f.stats()).summary.received, 0);
    assert.equal(await count(), 1); assert.equal(await News.countDocuments(),0); assert.equal(await Article.countDocuments(),0);
  });

  await t.test('invalid or conflicting creates cannot become successful receipts', async () => {
    for (const [body, k] of [[{...form, headline:'  '},randomUUID()],[{...form,story:{}},randomUUID()],
      [{...form,headline:'x'.repeat(201)},randomUUID()],[{...form,story:'y'.repeat(50001)},randomUUID()],
      [{...form,category:['Regional']},randomUUID()],[{...form,action:'typo'},randomUUID()],[form,'bad-key']]) {
      const r = await create(body,k); assert.equal(r.status,400); assert.equal(r.body.ok,false); assert.equal(r.body.item,undefined);
    }
    await check('post',url,400,'owner',form);
    const clash=await create({...form,headline:'Different request'}); assert.equal(clash.status,409); assert.equal(clash.body.item,undefined);
    assert.equal(await count(),1);
  });

  await t.test('a second verified owner can use the same key only for their own row', async () => {
    const second = await f.load('models/ReporterContact').create({fullName:'Second synthetic account',email:'second-draft@example.invalid',
      emailLower:'second-draft@example.invalid',status:'active',portalAccessEnabled:true,portalAuthVersion:0});
    const {token}=await f.load('services/reporterPortalSessionService').createReporterSession(second);
    const headers={Authorization:`Bearer ${token}`};
    const other=await f.http.post(url).set(headers).set('Idempotency-Key',key).send(form);
    assert.equal(other.status,201); assert.notEqual(other.body.item.id,id);
    const list=await f.http.get(url).set(headers);assert.equal(list.status,200);assert.deepEqual(list.body.items.map(s=>s.id),[other.body.item.id]);
    for (const alias of ['/api/community-reporter/my-stories', '/api/public/community-reporter/reporter-stories']) {
      const mine=await check('get',alias,200,'owner');
      const theirs=await f.http.get(alias).set(headers);
      assert.deepEqual(mine.stories.map(s=>s.id),[id]);
      assert.equal(theirs.status,200);assert.deepEqual(theirs.body.stories.map(s=>s.id),[other.body.item.id]);
    }
    assert.equal((await f.http.get(`${url}/${id}`).set(headers)).status,404);
    assert.equal((await f.http.patch(`${url}/${id}`).set(headers).send({headline:'Not mine'})).status,404);
    assert.equal((await f.http.get(`${url}/${id}`)).status,401);
    assert.equal(await count(),2);
  });

  await t.test('unsubmitted content and legacy draft titles stay outside editorial and directory surfaces', async () => {
    const Profile=f.load('models/ReporterProfile'), Contact=f.load('models/ReporterContact');
    const standby=await Story.collection.insertOne({headline:'Legacy unpublished marker', body:'Legacy body',
      status:'draft', reporterId:contact._id, reporterAccountId:contact._id, submittedByAccountId:contact._id});
    const stale = { totalStories: 11, lastStoryTitle: 'Legacy unpublished marker', lastStoryAt: new Date() };
    await Contact.collection.updateOne({_id:contact._id},{$set:{stats:stale}});
    const profile=await Profile.collection.insertOne({displayName:'Fixture',reporterContactId:contact._id,primaryEmail:contact.email,
      stats:stale,flags:[],createdAt:new Date(),status:'active'});
    await Story.collection.updateOne({_id:standby.insertedId},{$set:{reporterProfileId:profile.insertedId}});
    await f.load('models/ReporterStoryLink').collection.insertOne({profileId:profile.insertedId,submissionId:standby.insertedId});
    await f.load('models/ReporterActivityLog').collection.insertMany([
      {profileId:profile.insertedId,type:'story_linked',message:'Legacy unpublished marker',metadata:{submissionId:String(standby.insertedId)}},
      {profileId:profile.insertedId,type:'note',message:'Private referenced note',metadata:{submissionId:String(standby.insertedId)}},
      {profileId:profile.insertedId,type:'note',message:'Visible staff note'},
    ]);
    for (const path of ['/api/admin/community/my-stories?status=all',`${f.admin}?status=all`,
      '/api/admin/community-reporter/contacts',`/api/admin/community-reporter/contacts/${contact._id}/stories`,
      `/api/admin/community-reporter/contacts/${contact._id}/profile`,
      `/api/admin/community/reporter-directory/lookup?identifier=${contact._id}`,
      `/api/admin/community-reporter/network/profiles/${profile.insertedId}/debug`]) {
      const page=await check('get',path);
      assert.ok(!JSON.stringify(page).includes('Legacy unpublished marker'),path);
      assert.ok(!JSON.stringify(page).includes('Private referenced note'),path);
      assert.ok(!JSON.stringify(page).includes(form.headline),path);
      if(path.endsWith('/debug')) {
        assert.equal(page.storyCounts.reporterStoryLinks,0);
        assert.equal(page.profile.stats.totalStories,0);
      }
      if(path.endsWith('/profile')) assert.ok(page.profile.activity.some(a=>a.message==='Visible staff note'));
    }
    for (const sid of [id,String(standby.insertedId)]) {
      await check('get',`${f.admin}/${sid}`,404);
      await check('post',`${f.admin}/${sid}/approve`,404);
      await check('post',`${f.admin}/${sid}/decision`,404,'founder',{decision:'reject'});
      assert.equal((await check('get',`${url}/${sid}`,200,'owner')).item.reviewStatus,'DRAFT');
    }
    assert.equal(await Story.countDocuments({}),0);
    assert.equal((await Story.aggregate([{$count:'n'}])).length,0);
    const directory=await check('get',`${network}/directory`);
    assert.equal(directory.summary.activeThisMonth,0);
    assert.equal(directory.summary.lastSubmissionAt,null);
    assert.equal(directory.items.find(p=>p.id===String(profile.insertedId)).notesCount,1);
    assert.equal((await check('get',`${network}/insights/top-contributors`)).items[0].stats.totalStories,0);
    assert.equal((await check('get',`${network}/insights/high-contribution-unverified?minStories=1`)).items.length,0);
    assert.ok((await check('get',`${network}/inactive`)).items.some(p=>p._id===String(profile.insertedId)));
    assert.equal(await News.countDocuments(),0); assert.equal(await Article.countDocuments(),0);
  });

  await t.test('edits update the original row; clearing the body cannot restore an obsolete alias', async () => {
    const existingCount=await count();
    await check('patch',`${url}/${id}`,200,'owner',{action:'draft',story:'Interim body',category:'Regional'});
    const r=await check('patch',`${url}/${id}`,200,'owner',{action:'draft',story:'',headline:'Headline only after editing'});
    assert.equal(r.item.id,id);assert.equal(r.item.story,'');
    const again=(await create(form));assert.equal(again.status,200);assert.equal(again.body.item.headline,r.item.headline);
    await check('patch',`${url}/${id}`,400,'owner',{action:'draft',headline:'',story:''});
    await check('patch',`${url}/${id}`,400,'owner',{action:'submit',generalEthicsAccepted:true});
    const stored=(await check('get',`${url}/${id}`,200,'owner')).item;
    assert.equal(stored.headline,r.item.headline);assert.equal(stored.story,'');assert.equal(await count(),existingCount);
  });

  await t.test('only an affirmative final request with complete content enters the queue', async () => {
    const existingCount=await count();
    const full={headline:'Submitted headline',story:'Complete story',category:'Regional',action:'submit'};
    for(const declaration of [{},{generalEthicsAccepted:false},{generalEthicsAccepted:'true'}]) {
      for(const [verb,dest] of [['post',url],['patch',`${url}/${id}`]]) {
        const r=await check(verb,dest,400,'owner',{...full,...declaration});
        assert.equal(r.ok,false);assert.equal(r.item,undefined);
      }
    }
    const concurrent=await Promise.all([1,2].map(()=>f.request('patch',`${url}/${id}`,'owner',{...full,generalEthicsAccepted:true})));
    assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
    const receipt=concurrent.find(r=>r.status===200).body;
    assert.equal(receipt.item.id,id);assert.equal(receipt.item.reviewStatus,'SUBMITTED');assert.equal(receipt.item.canEdit,false);
    assert.equal((await create(form)).status,409);
    await check('patch',`${url}/${id}`,409,'owner',{action:'draft',headline:'Too late'});
    const submitted=await Story.findById(id).lean();
    assert.equal(submitted.generalEthicsAccepted,true);assert.ok(submitted.generalEthicsAcceptedAt instanceof Date);
    assert.equal(submitted.acceptTerms,false);assert.equal(submitted.confirmRightsToShare,false);
    assert.equal(submitted.body,full.story); assert.equal(submitted.status,'SUBMITTED'); assert.equal(await count(),existingCount);
    const detail=await check('get',`${f.admin}/${id}`);assert.equal(detail.submission.headline,full.headline);
    const list=await check('get','/api/admin/community-reporter/contacts');
    const released=list.items.find(item=>item.id===String(contact._id));
    assert.equal(released.totalStories,1);assert.equal(released.lastStoryTitle,full.headline);
    const history=await check('get',`/api/admin/community-reporter/contacts/${contact._id}/stories`);
    assert.deepEqual(history.items.map(item=>item.id),[id]);
    assert.equal((await f.stats()).summary.received,1);
    const directory=await check('get',`${network}/directory?page=999`);
    assert.equal(directory.page,1);
    assert.equal(directory.summary.activeThisMonth,1);
    assert.equal(directory.summary.lastSubmissionAt,submitted.createdAt.toISOString());
    const active=directory.items.find(p=>p.id===String(submitted.reporterProfileId));
    assert.equal(active.storyCount,1);assert.equal(active.publishedCount,0);
    const high=await check('get',`${network}/insights/high-contribution-unverified?minStories=1`);
    assert.deepEqual(high.items.map(p=>p._id),[active.id]);
    const debug=await check('get',`${network}/profiles/${active.id}/debug`);
    assert.equal(debug.storyCounts.reporterStoryLinks,1);
    assert.equal(debug.recentSubmissions[0].headline,full.headline);
    assert.ok(!(await check('get',`${network}/inactive`)).items.some(p=>p._id===active.id));
    assert.equal(await News.countDocuments(),0);assert.equal(await Article.countDocuments(),0);
  });

  await t.test('a storage failure is not a draft receipt and the same key can safely retry', async t2 => {
    const n=await count(), retryKey=randomUUID();
    const insert=t2.mock.method(Story,'create',async()=>{throw new Error('synthetic storage interruption');});
    const r=await create(form,retryKey);
    assert.equal(r.status,500);assert.equal(r.body.ok,false);assert.equal(r.body.item,undefined);assert.equal(await count(),n);
    insert.mock.restore();
    const retry=await create(form,retryKey);assert.equal(retry.status,201);assert.ok(retry.body.item.id);assert.equal(await count(),n+1);
  });
});
