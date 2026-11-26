const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { openEditorialFixture } = require('./helpers/communityEditorialDb');

test('keyed public editions on an owned disposable MongoDB replica', { skip: !process.env.NP5B_FIXTURE_URI }, async t => {
  const { http, News } = await openEditorialFixture(t);
  const key = 'Test.[edition]+', root = new Types.ObjectId();
  const makeRow = (key, lang, fields = {}) => ({
    _id: new Types.ObjectId(), translationKey: key, translationGroupId: key, lang, language: lang,
    title: `Native ${lang}`, status: 'published', ...fields,
  });
  const rows = ['en', 'hi', 'gu'].map(lang => makeRow(key, lang, {
    ...(lang === 'en' ? { _id: root } : {}), sourceArticleId: root, originalLang: 'en',
    translationMeta: { sourceArticleId: root, targetLanguage: lang },
  }));
  await News.collection.insertMany(rows);
  const read = (params, headers = {}, mount = '/api/public/news') =>
    http.get(`${mount}/translation`).query(params).set(headers);
  const found = (r, row) => {
    assert.equal(r.status, 200); assert.match(r.headers['cache-control'], /no-store/);
    assert.equal(r.body.id, String(row._id)); assert.equal(r.body.title, row.title);
    assert.equal(r.body.language, row.lang.toLowerCase()); assert.equal(r.body.lang, r.body.language);
    assert.equal(r.body.translationKey, row.translationKey); assert.equal(r.body.translationGroupId, row.translationGroupId);
    assert.equal(r.body.sourceArticleId, undefined); assert.equal(r.body.translationMeta, undefined);
  };
  const absent = async params => {
    const r = await read(params); assert.equal(r.status, 404); assert.equal(r.body.title, undefined);
  };
  const conflict = async params => {
    const r = await read(params); assert.equal(r.status, 409); assert.equal(r.body.title, undefined);
  };

  await t.test('both public mounts return exactly the native published editions; an omitted locale prefers the source', async () => {
    for (const mount of ['/api/public/news', '/admin-api/public/news']) {
      for (const row of rows) found(await read({ translationKey: key, lang: row.lang }, {}, mount), row);
      found(await read({ translationKey: key }, {}, mount), rows[0]);
    }
    await absent({ translationKey: key.toLowerCase() });
    await absent({ translationKey: 'TestXedition' });
    await absent({ translationKey: 'missing' });
  });

  await t.test('supported aliases and query/header precedence; unsupported-only and nonscalar inputs are client errors', async () => {
    const aliases = { en: ['EN-us', 'english', 'eng'], hi: ['HI_in', 'hindi', 'hin', '\u0939\u093f\u0928\u094d\u0926\u0940'],
      gu: ['GU-IN', 'Gujarati', 'gujrati', 'guj', 'gj', '\u0a97\u0ac1\u0a9c\u0ab0\u0abe\u0aa4\u0ac0'] };
    for (const row of rows) for (const language of aliases[row.lang]) {
      found(await read({ translationKey: key, language }, { 'x-lang': 'en' }), row);
    }
    found(await read({ translationKey: key, lang: 'gu', language: 'hi' }), rows[2]);
    found(await read({ translationKey: key, lang: 'zz' }, { 'x-language': 'HI' }), rows[1]);
    found(await read({ translationKey: key }, { 'x-lang': 'gj' }), rows[2]);
    for (const q of [{ translationKey: key, lang: 'zz' }, { translationKey: key, language: '' },
      { translationKey: [key, 'other'] }, { translationKey: key, lang: ['gu', 'en'] }, { lang: 'gu' }]) {
      assert.equal((await read(q)).status, 400);
    }
    assert.equal((await read({ translationKey: key }, { 'x-language': 'fr' })).status, 400);
  });

  await t.test('either stored key field is sufficient; body, original language and absent labels are not edition identity', async () => {
    const native = makeRow('group-only', 'GU'); delete native.translationKey; delete native.language;
    const keyed = makeRow('key-only', 'hi'); delete keyed.translationGroupId;
    const body = '\u0a97\u0ac1\u0a9c\u0ab0\u0abe\u0aa4\u0ac0 '.repeat(10);
    const unlabeled = { _id: new Types.ObjectId(), status: 'published', translationKey: 'unlabelled', originalLang: 'gu', title: body };
    const labelled = makeRow('only-en', 'en', { title: body, content: body });
    await News.collection.insertMany([native, keyed, unlabeled, labelled]);
    found(await read({ translationKey: 'group-only', lang: 'gu' }), native);
    found(await read({ translationKey: 'key-only', lang: 'hi' }), keyed);
    found(await read({ translationKey: 'only-en', lang: 'en' }), labelled);
    for (const k of ['only-en', 'unlabelled', 'key-only']) await absent({ translationKey: k, lang: 'gu' });
    await absent({ translationKey: 'unlabelled' });
  });

  await t.test('duplicate native editions and contradictory language, group or source ownership are not resolved by database order', async () => {
    const fixtures = [
      [makeRow('duplicate', 'gu'), makeRow('duplicate', 'gu')],
      [makeRow('contradiction', 'gu', { language: 'en' })],
      [makeRow('target', 'gu', { translationMeta: { targetLanguage: 'hi' } })],
      [makeRow('key-collision', 'gu', { translationGroupId: 'foreign' })],
      [makeRow('root-collision', 'gu', { sourceArticleId: root }), makeRow('root-collision', 'en', { sourceArticleId: new Types.ObjectId() })],
      [makeRow('foreign-root', 'gu', { sourceArticleId: root })],
      [makeRow('dangling', 'gu', { sourceArticleId: new Types.ObjectId() })],
    ];
    for (const docs of fixtures) {
      await News.collection.insertMany(docs);
      await conflict({ translationKey: docs[0].translationKey, lang: 'gu' });
      await conflict({ translationKey: docs[0].translationKey });
    }
    found(await read({ translationKey: key, lang: 'en' }), rows[0]);
  });

  await t.test('private, draft, locked, deleted, scheduled and embargoed native rows stay absent', async () => {
    const future = new Date(Date.now() + 86_400_000);
    const states = [{ status: 'draft' }, { visibility: 'private' }, { isPrivate: true }, { deletedAt: new Date() },
      { locked: true }, { embargoUntil: future }, { publishedAt: future }, { publishAt: future },
      { scheduledAt: future }, { workflow: { locked: true } }, { workflow: { embargoUntil: future } }];
    for (const [i, flags] of states.entries()) {
      const k = `hidden-${i}`; await News.collection.insertOne(makeRow(k, 'gu', flags));
      await absent({ translationKey: k, lang: 'gu' }); await absent({ translationKey: k });
    }
    await News.collection.updateOne({ _id: rows[2]._id }, { $set: { status: 'draft' } });
    await absent({ translationKey: key, lang: 'gu' });
    for (const row of rows.slice(0, 2)) found(await read({ translationKey: key, lang: row.lang }), row);
    // The hidden source can confirm a link but can never supply the response.
    await News.collection.updateOne({ _id: root }, { $set: { visibility: 'private' } });
    await absent({ translationKey: key, lang: 'en' }); found(await read({ translationKey: key, lang: 'hi' }), rows[1]);
    found(await read({ translationKey: key }), rows[1]);
  });
});
