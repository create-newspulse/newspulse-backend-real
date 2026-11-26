const mongoose = require('mongoose');
const ReporterContact = require('../models/ReporterContact');
const { normalizeEmail } = require('../lib/normalizeEmail');

const enabledStatuses = ['active', 'watchlist'];
const isAccountId = value => /^[0-9a-f]{24}$/i.test(String(value || ''));
const isGeneration = value => Number.isSafeInteger(value) && value >= 0;
const isDbReady = () => mongoose.connection.readyState === 1;

function canonicalMailbox(account) {
  const email = normalizeEmail(account?.email);
  // A single mailbox, never a display name, list, or provider command.
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(email)
    || email.length > 254 || email.indexOf('@') > 64 || email.includes('..')) return null;
  if (account.emailLower && normalizeEmail(account.emailLower) !== email) return null;
  // Some legacy reporter keys are opaque IDs, not mailbox aliases.
  if (String(account.reporterKey || '').includes('@') && normalizeEmail(account.reporterKey) !== email) return null;
  return email;
}

function isPortalAccountEnabled(account) {
  // Directory visibility and journalist verification are separate from account standing.
  return !!account && account.portalAccessEnabled === true && enabledStatuses.includes(account.status);
}

function currentAccountFilter(account) {
  return {
    _id: account._id,
    email: account.email,
    portalAuthVersion: account.portalAuthVersion,
    portalAccessEnabled: true,
    status: { $in: enabledStatuses },
  };
}

async function findMailboxCandidates(email, { lean = true } = {}) {
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mailbox = new RegExp(`^\\s*${escaped}\\s*$`, 'i');
  return ReporterContact.find({ $or: [{ email: mailbox }, { emailLower: mailbox }, { reporterKey: mailbox }] },
    null, { lean }).limit(2);
}

async function resolveReporterFromEmail(value, { create = false } = {}) {
  const email = normalizeEmail(value);
  if (!isDbReady() || !canonicalMailbox({ email })) return null;
  let rows = await findMailboxCandidates(email);
  if (rows.length === 0 && create) {
    // Never backfill a login identity from a story, or edit a contact found by an alias.
    try {
      await ReporterContact.findOneAndUpdate({ email }, {
        $setOnInsert: { email, emailLower: email, reporterKey: email, fullName: 'Reporter' },
      }, { upsert: true, setDefaultsOnInsert: true });
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
    rows = await findMailboxCandidates(email);
  }
  return rows.length === 1 && isAccountId(rows[0]._id) && isGeneration(rows[0].portalAuthVersion)
    && canonicalMailbox(rows[0]) === email ? rows[0] : null;
}

module.exports = {
  canonicalMailbox, currentAccountFilter, findMailboxCandidates, isAccountId, isDbReady, isGeneration,
  isPortalAccountEnabled, resolveReporterFromEmail,
};
