/* eslint-env jest */

// Mail must survive the mail server being unreachable: startup carries on, and mails are
// kept and sent when it recovers. Uses a fake SMTP server on this machine.

process.env.TESTING = process.env.TESTING || 'mail-outbox'

const net = require('net')
const testhelper = require('./testhelper')

jest.spyOn(console, 'log').mockImplementation(testhelper.accumulog)
jest.spyOn(console, 'error').mockImplementation(testhelper.accumulog)

const app = require('../app')
const models = require('../models')
const utils = require('../utils')
const mailutils = require('../routes/mailutils')

// mode: 'ok' takes mail, 'silent' accepts connections but never says anything
function fakeSmtpServer () {
  const fake = { mode: 'ok', received: [], sockets: new Set() }
  const server = net.createServer(socket => {
    fake.sockets.add(socket)
    socket.on('close', () => fake.sockets.delete(socket))
    socket.on('error', () => {})
    if (fake.mode === 'silent') return
    let buffer = ''
    let mail = { to: [], text: '' }
    let indata = false
    const reply = line => socket.write(line + '\r\n')
    reply('220 fake ESMTP')
    socket.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (indata) {
          if (line === '.') {
            indata = false
            fake.received.push(mail)
            mail = { to: [], text: '' }
            reply('250 queued')
          } else mail.text += line + '\n'
        } else if (/^RCPT TO/i.test(line)) {
          if (line.includes('refused@')) reply('550 no such user')
          else {
            mail.to.push(line.match(/<(.*)>/)[1])
            reply('250 ok')
          }
        } else if (/^DATA/i.test(line)) {
          indata = true
          reply('354 go on')
        } else if (/^QUIT/i.test(line)) {
          reply('221 bye')
          socket.end()
        } else reply('250 ok')
      }
    })
  })
  fake.start = (port) => new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port || 0, '127.0.0.1', () => {
      fake.port = server.address().port
      resolve()
    })
  })
  fake.stop = () => new Promise(resolve => {
    for (const socket of fake.sockets) socket.destroy()
    if (server.listening) server.close(resolve)
    else resolve()
  })
  return fake
}

async function startApp (port, extra) {
  return await app.checkDatabases(async () => {
    await models.mailouts.destroy({ where: {} })
    await models.sites.destroy({ where: {} })
    await models.sites.create({
      url: '',
      name: 'Test site',
      publicsettings: '{}',
      privatesettings: JSON.stringify({
        'transport-sendmail': false,
        'transport-newline': '',
        'transport-path': '',
        'transport-host': '127.0.0.1',
        'transport-port': port,
        'email-from': 'from@example.org',
        'admin-email': 'admin@example.org',
        ...extra
      })
    })
  })
}

const subjects = fake => fake.received.map(mail => mail.text.match(/^Subject: (.*)$/m)[1])

// Mail is sent in the background, so give it a moment
async function untilReceived (fake, count) {
  for (let i = 0; i < 200 && fake.received.length < count; i++) await utils.asyncSleep(10)
}

describe('MAIL OUTBOX', () => {
  let fake
  beforeEach(async () => {
    fake = fakeSmtpServer()
    await fake.start()
  })
  afterEach(async () => {
    await fake.stop()
    jest.restoreAllMocks()
  })

  it('starts up without waiting for a mail server that does not answer', async () => {
    fake.mode = 'silent'
    const start = Date.now()
    expect(await startApp(fake.port)).toBe(1)
    expect(Date.now() - start).toBeLessThan(3000)
  })

  it('saves mail before returning, without waiting for the mail server', async () => {
    fake.mode = 'silent'
    await startApp(fake.port)
    const start = Date.now()
    await utils.asyncMail('a@example.org', 'Saved', 'Body')
    expect(Date.now() - start).toBeLessThan(1000)
    expect(await models.mailouts.count({ where: { subject: 'Saved', status: 'waiting' } })).toBe(1)
  })

  it('sends mail straight away when the mail server is up', async () => {
    await startApp(fake.port)
    await utils.asyncMail('author@example.org', 'Hello', 'Body text', 'owner@example.org')
    await untilReceived(fake, 1)
    expect(subjects(fake)).toEqual(['Hello'])
    expect(fake.received[0].to).toEqual(['author@example.org', 'owner@example.org'])
    expect(fake.received[0].text).toContain('Body text')
  })

  it('keeps mail while the server is down and sends it once, in order, when it recovers', async () => {
    const port = fake.port
    await fake.stop()
    await startApp(port)
    await utils.asyncMail('a@example.org', 'First', 'Body')
    await utils.asyncMail('b@example.org', 'Second', 'Body')
    await utils.retryMail()
    expect(utils.getMailProblem().problem).toContain('will be sent')

    await fake.start(port)
    await utils.retryMail()
    await utils.retryMail()
    expect(subjects(fake)).toEqual(['First', 'Second'])
    expect(utils.getMailProblem()).toBeNull()
  })

  it('sends mail left behind by an earlier run of the app', async () => {
    await startApp(fake.port)
    await models.mailouts.create({ dt: new Date(), toemail: 'a@example.org', subject: 'Left behind', body: 'Body' })
    await utils.retryMail()
    expect(subjects(fake)).toEqual(['Left behind'])
  })

  it('clears the problem once the server recovers, even with nothing to send', async () => {
    const port = fake.port
    await fake.stop()
    await startApp(port)
    await utils.retryMail()
    expect(utils.getMailProblem()).not.toBeNull()
    await fake.start(port)
    await utils.retryMail()
    expect(utils.getMailProblem()).toBeNull()
  })

  it('does not let a refused address hold up other mail, or retry it', async () => {
    const port = fake.port
    await fake.stop()
    await startApp(port)
    await utils.asyncMail('refused@example.org', 'Refused', 'Body')
    await utils.asyncMail('a@example.org', 'Fine', 'Body')
    await utils.retryMail()
    await fake.start(port)
    await utils.retryMail()
    expect(subjects(fake)).toEqual(['Fine'])
    const refused = await models.mailouts.findOne({ where: { subject: 'Refused' } })
    expect(refused.status).toBe('failed')
    expect(refused.lasterror).toContain('550')
  })

  it('does not send mail that has expired, such as an old password reset link', async () => {
    const port = fake.port
    await fake.stop()
    await startApp(port)
    await utils.asyncMail('a@example.org', 'Old link', 'Body', false, new Date(Date.now() - 1000))
    await utils.asyncMail('a@example.org', 'New link', 'Body', false, new Date(Date.now() + 60000))
    await utils.retryMail()
    await fake.start(port)
    await utils.retryMail()
    expect(subjects(fake)).toEqual(['New link'])
  })

  it('gives a template mail the expiry time it was sent with', async () => {
    await startApp(fake.port)
    const template = { subject: 'Reset link', body: 'Body', sendToUser: true, getPubrole: async () => null }
    const user = { id: 1, email: 'a@example.org' }
    const expires = new Date(Date.now() - 1000)
    await mailutils.sendOneTemplate(1, template, { url: 'example.org' }, false, false, user, false, false, false, false, { mailexpires: expires })
    await utils.retryMail()
    const dbmail = await models.mailouts.findOne({ where: { subject: 'Reset link' } })
    expect(dbmail.expires).toEqual(expires)
    expect(dbmail.status).toBe('expired')
    expect(subjects(fake)).toEqual([])
  })

  it('does not send a mail that another copy of the app is already sending', async () => {
    await startApp(fake.port)
    await models.mailouts.create({ dt: new Date(), toemail: 'a@example.org', subject: 'Claimed', body: 'Body', claimeduntil: new Date(Date.now() + 60000) })
    await models.mailouts.create({ dt: new Date(), toemail: 'a@example.org', subject: 'Abandoned', body: 'Body', claimeduntil: new Date(Date.now() - 60000) })
    await utils.retryMail()
    expect(subjects(fake)).toEqual(['Abandoned'])
  })

  it('sends each mail once when several are queued at the same moment', async () => {
    await startApp(fake.port)
    await Promise.all([1, 2, 3, 4].map(n => utils.asyncMail('a@example.org', 'Mail ' + n, 'Body')))
    await utils.retryMail()
    expect(subjects(fake).sort()).toEqual(['Mail 1', 'Mail 2', 'Mail 3', 'Mail 4'])
  })

  it('still sends mail if it cannot be saved first', async () => {
    await startApp(fake.port)
    jest.spyOn(models.mailouts, 'create').mockRejectedValue(new Error('no such table'))
    await utils.asyncMail('a@example.org', 'Not saved', 'Body')
    await untilReceived(fake, 1)
    expect(subjects(fake)).toEqual(['Not saved'])
  })

  it('does not save up mail while sending is deliberately stopped', async () => {
    await startApp(fake.port, { stopmailfile: __filename })
    await utils.asyncMail('a@example.org', 'Stopped', 'Body')
    expect(await models.mailouts.count()).toBe(0)
    expect(utils.getMailProblem().problem).toContain('stopped')
  })

  it('remembers when the problem started, not when it was last seen', async () => {
    const port = fake.port
    await fake.stop()
    await startApp(port)
    await utils.retryMail()
    const since = utils.getMailProblem().since
    await utils.asyncSleep(20)
    await utils.retryMail()
    expect(utils.getMailProblem().since).toBe(since)
  })
})
