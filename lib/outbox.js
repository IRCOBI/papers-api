// Mails are saved in the mailouts table before they are sent. If the mail server can't be
// reached they stay there, and are sent the next time the queue is run.

const { Op } = require('sequelize')
const models = require('../models')
const logger = require('../logger')

// If the app stops part-way through a send, the mail can be tried again after this long
const CLAIM_MS = 5 * 60 * 1000
// Give up on a mail the server keeps putting off (eg mailbox full) after this long
const DEFER_MS = 3 * 24 * 60 * 60 * 1000

// nodemailer errors that mean no mail can be sent at the moment, whoever it is to
const SERVER_ERRORS = ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ETLS', 'EAUTH', 'ENOAUTH', 'EPROTOCOL']

let running = null
let runagain = false

function errorText (err) {
  return (err && err.message) || String(err)
}

function isServerProblem (err) {
  return SERVER_ERRORS.includes(err.code) || err.command === 'MAIL FROM'
}

// Refused for good, so there is no point in trying this mail again
function isRefused (err) {
  return err.responseCode >= 500 || (err.code === 'EENVELOPE' && err.command === 'API')
}

async function add (toemail, subject, body, bccemail, expires) {
  return await models.mailouts.create({ dt: new Date(), toemail, subject, body, bccemail: bccemail || null, expires: expires || null })
}

async function countWaiting () {
  return await models.mailouts.count({ where: { status: 'waiting' } })
}

// Claim a mail, so that two copies of the app (eg during a deploy) can't both send it
async function claim (dbmail) {
  const now = new Date()
  const [claimed] = await models.mailouts.update(
    { claimeduntil: new Date(now.getTime() + CLAIM_MS) },
    { where: { id: dbmail.id, status: 'waiting', claimeduntil: { [Op.or]: [null, { [Op.lt]: now }] } } }
  )
  return claimed === 1
}

// Not dbmail.update(), as that skips values which look unchanged and dbmail doesn't know it was claimed
async function record (dbmail, values) {
  await models.mailouts.update({ claimeduntil: null, ...values }, { where: { id: dbmail.id } })
}

// Returns an error if the mail server can't be used at the moment, otherwise null
async function sendOne (dbmail, send) {
  if (dbmail.expires && dbmail.expires < new Date()) {
    logger.log('Mail expired before it could be sent', dbmail.id, dbmail.subject)
    await record(dbmail, { status: 'expired' })
    return null
  }
  if (!await claim(dbmail)) return null

  let err = null
  try {
    await send({ to: dbmail.toemail, bcc: dbmail.bccemail, subject: dbmail.subject, text: dbmail.body })
  } catch (e) {
    err = e || new Error('Unknown error')
  }
  const attempts = dbmail.attempts + 1
  if (!err) {
    await record(dbmail, { status: 'sent', sentdt: new Date(), attempts, lasterror: null })
    return null
  }

  const values = { attempts, lasterror: errorText(err) }
  const serverProblem = isServerProblem(err)
  if (!serverProblem && (isRefused(err) || Date.now() - dbmail.dt.getTime() > DEFER_MS)) {
    values.status = 'failed'
    logger.log('Giving up on mail', dbmail.id, dbmail.subject, errorText(err))
  }
  await record(dbmail, values)
  return serverProblem ? err : null
}

async function sendWaiting (send) {
  let lastid = 0
  while (true) {
    const dbmail = await models.mailouts.findOne({ where: { status: 'waiting', id: { [Op.gt]: lastid } }, order: [['id', 'ASC']] })
    if (!dbmail) return null
    lastid = dbmail.id
    const serverError = await sendOne(dbmail, send)
    if (serverError) return serverError // The rest would fail too, so leave them for next time
  }
}

// Send everything that is waiting, oldest first. Only one run at a time: a call made during
// a run makes it look again at the end, for mails added since.
// Returns an error if the mail server can't be used at the moment, otherwise null
function run (send) {
  if (running) {
    runagain = true
    return running
  }
  running = (async () => {
    try {
      let serverError = null
      do {
        runagain = false
        serverError = await sendWaiting(send)
      } while (runagain && !serverError)
      return serverError
    } finally {
      running = null
    }
  })()
  return running
}

module.exports = { add, run, countWaiting, errorText }
