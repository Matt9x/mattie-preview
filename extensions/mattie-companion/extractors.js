// Shared by injected content scripts and DOM fixture tests. No network or storage.
(() => {
  const compact = (value, limit = 4000) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit)
  const pick = (el, selectors) => compact(el?.querySelector(selectors)?.textContent)
  const rows = (el, selectors) => Array.from(el.querySelectorAll(selectors))
  const dueLabel = /\b(?:due(?:\s+date)?|deadline|closes?)\b|截止|应交|到期|截至|关闭(?:时间|日期)/i
  const dateHint = /20\d\d[-/.年]\d{1,2}[-/.月]\d|\b\d{1,2}\/\d{1,2}\/20\d\d\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b\d{1,2}:\d{2}\b/i
  const moodleActivity = /\/mod\/(?:assign|quiz)\/view\.php$/i
  const blackboardDetail = 'bb-assignment,bb-document,.assignment-content,[data-automation-id=assessment-content],' +
    '[data-analytics-id*=assessment i][data-analytics-id*=detail i],[data-analytics-id*=assignment i][data-analytics-id*=detail i],' +
    '[data-analytics-id*=assessment i][data-analytics-id*=panel i]'
  const blackboardTitle = '[data-automation-id=assessment-title],[data-analytics-id*=assessment-title i],' +
    '[data-analytics-id*=assignment-title i],.document-title'
  function cleanUrl(value, base) {
    if (!value) return ''
    try {
      const url = new URL(value, base)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return ''
      for (const key of [...url.searchParams.keys()]) {
        if (/token|signature|auth|secret|password|sesskey|^code$|^state$|^key-pair-id$|^x-amz-/i.test(key)) url.searchParams.delete(key)
      }
      if (/token=|password=|auth=/i.test(url.hash)) url.hash = ''
      return url.href
    } catch { return '' }
  }
  function sourceFor(value) {
    let url
    try { url = new URL(value) } catch { return '' }
    if (!['http:', 'https:'].includes(url.protocol)) return ''
    if (url.hostname === 'moodle.scnu.edu.cn') return 'scnu-moodle'
    if (url.hostname === 'blackboard.com' || url.hostname.endsWith('.blackboard.com') ||
      url.hostname === 'myaberdeen.abdn.ac.uk' || (url.hostname === 'www.abdn.ac.uk' && /^\/myaberdeen(?:\/|$)/i.test(url.pathname))) return 'abdn-blackboard'
    return ''
  }
  function bodyText(el) {
    if (!el) return ''
    const clone = el.cloneNode(true)
    rows(clone, 'script,style,noscript,nav,form,input,textarea,select,button,iframe,[hidden],[aria-hidden=true],[contenteditable=true]').forEach(node => node.remove())
    return compact(clone.textContent)
  }
  function due(el, source) {
    if (!el) return ''
    if (el.tagName?.toLowerCase() === 'tr') {
      const table = el.closest('table')
      const headings = table ? rows(table, 'thead th') : []
      const col = headings.findIndex(header => dueLabel.test(header.textContent))
      if (col >= 0 && el.children[col]) return compact(el.children[col].textContent, 240)
    }
    for (const row of rows(el, 'tr')) {
      const heading = row.querySelector('th,td:first-child')
      if (dueLabel.test(heading?.textContent || '')) {
        const cell = heading.nextElementSibling
        if (cell?.matches('td')) {
          const raw = compact(cell.querySelector('time[datetime]')?.getAttribute('datetime') || cell.textContent, 240)
          if (raw) return raw
        }
      }
    }
    const dueFields = '[data-due-date],.due-date,.dueDate,[data-test-id*=due-date],[data-automation-id*=due-date]'
    const fields = source === 'abdn-blackboard'
      ? dueFields + ',[class*=due i],[data-analytics-id*=due i],[data-analytics-id*=deadline i],[data-analytics-id*=close i]'
      : dueFields + ',[data-region=activity-dates] > *, .activity-dates > *, .activity-dates p'
    for (const node of rows(el, fields)) {
      const raw = compact(node.getAttribute('data-due-date') || node.querySelector('time[datetime]')?.getAttribute('datetime') || node.textContent, 240)
      const labeled = dueLabel.test(compact(node.textContent, 240))
      if (dateHint.test(raw) && (labeled || !node.closest('[data-region=activity-dates],.activity-dates'))) return raw
    }
    for (const time of rows(el, 'time[datetime]')) {
      if (dueLabel.test(compact(time.parentNode?.textContent, 300))) return compact(time.getAttribute('datetime') || time.textContent, 240)
    }
    for (const node of rows(el, 'dt,label,span,p,div,[role=cell]')) {
      const label = compact(node.textContent, 240)
      if (node.children.length > 1 || !/^(?:due(?: date)?|deadline|closes?|课程截止时间|截止(?:时间|日期)?|关闭(?:时间|日期))(?:\s+(?:at|on))?\s*(?:[:：\d]|$)/i.test(label)) continue
      if (dateHint.test(label)) return label
      const next = node.nextElementSibling
      const value = compact(next?.querySelector('time[datetime]')?.getAttribute('datetime') || next?.textContent, 240)
      if (dateHint.test(value)) return value
    }
    return ''
  }
  function attachments(el, base) {
    const found = new Map()
    for (const link of rows(el, 'a[href]')) {
      const url = cleanUrl(link.getAttribute('href'), base)
      if (!url || !(/(?:pluginfile\.php|bbcswebdav|\/xid-\d|\/attachments?\/|\/files\/|[.](?:pdf|docx?|xlsx?|pptx?|zip|csv|txt|png|jpg)(?:[?#]|$))/i.test(url) ||
        link.hasAttribute('download') || link.closest('.attachments,[data-attachment],bb-attachment,.fileuploadsubmission,.activity-description'))) continue
      const name = compact(link.textContent || link.getAttribute('title') || new URL(url).pathname.split('/').pop(), 240)
      if (name) found.set(url, { name, url })
      if (found.size >= 20) break
    }
    return [...found.values()]
  }
  function canonical(doc, href) {
    const candidate = cleanUrl(doc.querySelector('link[rel~=canonical]')?.getAttribute('href'), href)
    return candidate && new URL(candidate).origin === new URL(href).origin ? candidate : cleanUrl(href, href)
  }
  function courseName(el) {
    return pick(el, '[data-region=course-name],.coursename,.course-name,.course-title,[data-testid=course-name],[data-automation-id*=course-name],[data-test-id*=course-name],[data-analytics-id*=course-name i]') ||
      pick(el, '.breadcrumb a[href*="/course/view.php"],.page-header-headings a[href*="/course/view.php"],a[href*="/course/view.php"]')
  }
  function rowItems(containers, source, doc, href) {
    const result = new Map()
    const pageCourse = source === 'scnu-moodle' ? courseName(doc) || (
      /\/course\/view\.php$/i.test(new URL(href).pathname) ? pick(doc, '.page-header-headings h1') : '') : ''
    for (const row of containers) {
      const link = source === 'scnu-moodle' ? row.querySelector('a[href*="/mod/assign/view.php"],a[href*="/mod/quiz/view.php"]') :
        row.querySelector('a[href*="/outline/"], a[href*="/assessment"],a[href*="/content/"]') || row.querySelector('a[href]')
      if (!link && source === 'scnu-moodle') continue
      const url = cleanUrl(link?.getAttribute('href'), href) || canonical(doc, href)
      if (!sourceFor(url)) continue
      const title = pick(row, '[data-region=event-name],.event-name,.item-title,.activity-title,.stream-title,.js-title,[data-automation-id*=item-title],[data-test-id*=item-title],[data-analytics-id*=item-title i],h2,h3,h4') || compact(link?.textContent, 240)
      if (!title) continue
      const course = courseName(row) || pageCourse
      const rawDueText = due(row, source) || (source === 'scnu-moodle' ? compact(row.querySelector('time')?.getAttribute('datetime') || pick(row, '.event-date,.date')) : '')
      result.set(JSON.stringify([url, title, course]), { source, title: compact(title, 240), course, url, rawDueText,
        body: bodyText(row), attachments: attachments(row, href) })
      if (result.size >= 50) break
    }
    return [...result.values()]
  }
  function extractCourseItems(doc, href) {
    const source = sourceFor(href)
    const url = canonical(doc, href)
    const route = new URL(href)
    const heading = pick(doc, '.page-header-headings h1, main h1, [role=main] h1, #page-header h1, h1')
    const moodleDetail = source === 'scnu-moodle' && moodleActivity.test(route.pathname)
    if (source === 'scnu-moodle' && !moodleDetail) {
      const entries = rowItems(rows(doc, '[data-region=event-list-item],[data-region=event-item],[data-event-id],.event-list-item,.timeline-event,tr,li.activity.assign,li.activity.quiz'), source, doc, href)
      if (entries.length) return entries
    }
    if (source === 'abdn-blackboard') {
      let containers = rows(doc, '[data-stream-entry-id],[data-bbtype=stream-entry],[data-testid=stream-item],[data-automation-id=activity-stream-item],bb-stream-entry,bb-activity-stream-item,.stream-entry,.activity-stream-item,.activity-stream__item,' +
        '[data-analytics-id*=stream i][data-analytics-id*=card i],[data-analytics-id*=stream i][data-analytics-id*=entry i],' +
        '[data-analytics-id*=stream i][data-analytics-id*=item i]')
      if (!containers.length && /\/stream(?:[/?#]|$)/i.test(href)) containers = rows(doc, 'main li, [role=main] li, [role=listitem],main article')
      if (containers.length) {
        const entries = rowItems(containers, source, doc, href)
        if (entries.length) return entries
      }
    }
    const panel = source === 'abdn-blackboard' && doc.querySelector(blackboardDetail)
    const blackboardDocument = source === 'abdn-blackboard' && (panel || /\/(?:outline\/(?:assessment|document)|assessments?\/|content\/|blankPage\/)/i.test(route.pathname))
    if (moodleDetail || blackboardDocument) {
      const article = moodleDetail ? doc.querySelector('#intro, .activity-description') :
        (panel?.querySelector('.assignment-content,bb-document,bb-assignment') || panel)
      const title = (blackboardDocument && (pick(doc, blackboardTitle) || pick(panel, 'h1,h2,h3'))) || heading || pick(doc, 'main h2,[role=main] h2')
      const status = moodleDetail && rows(doc, '.submissionstatustable tr, .submissionstatus tr').filter(row =>
        /(?:submission status|grading status|提交状态|评分状态)/i.test(row.querySelector('th,td')?.textContent || '')
      ).map(row => compact(row.textContent, 500)).join(' ')
      const rawDueText = due(panel || doc, source) || (panel ? due(doc, source) : '')
      if (title && (moodleDetail || panel || rawDueText)) return [{ source, title: compact(title, 240), course: (panel && courseName(panel)) || courseName(doc), url, rawDueText,
        body: compact([bodyText(article || doc.querySelector('main,[role=main]')), status].filter(Boolean).join(' ')),
        attachments: attachments(panel || doc.querySelector('main,[role=main],#region-main') || doc, href) }]
    }
    return []
  }
  function pageDocuments(doc, href) {
    const documents = [{ doc, href, depth: 0 }]
    const seen = new Set([doc])
    const source = sourceFor(href)
    if (!source) return documents
    const origin = new URL(href).origin
    for (const entry of documents) {
      if (entry.depth >= 3 || documents.length >= 8) continue
      for (const frame of rows(entry.doc, 'iframe').slice(0, 24)) {
        try {
          const nested = frame.contentDocument
          const frameHref = frame.contentWindow?.location.href
          if (!nested || seen.has(nested) || !frameHref) continue
          const url = /^about:(?:blank|srcdoc)$/.test(frameHref) ? entry.href : frameHref
          if (new URL(url).origin !== origin || sourceFor(url) !== source) continue
          seen.add(nested)
          documents.push({ doc: nested, href: url, depth: entry.depth + 1 })
          if (documents.length >= 8) break
        } catch { /* The browser denies access to cross-origin and sandboxed frames. */ }
      }
    }
    return documents
  }
  function extractItems(doc, href, { auto = false, selection = '' } = {}) {
    if (!cleanUrl(href, href)) return []
    const route = new URL(href)
    if (sourceFor(href)) {
      const candidates = pageDocuments(doc, href).flatMap(page => extractCourseItems(page.doc, page.href))
      const items = new Map()
      for (const item of candidates) {
        const key = JSON.stringify([item.url, item.title])
        const previous = items.get(key)
        if (!previous || (!previous.rawDueText && item.rawDueText)) items.set(key, item)
      }
      if (items.size) return [...items.values()].slice(0, 50)
    }
    if (auto) return []
    const heading = pick(doc, 'main h1, [role=main] h1, #page-header h1, h1')
    const title = compact(doc.title || heading || route.hostname, 240)
    return [{ source: 'web-clip', title, url: canonical(doc, href), body: compact(selection) || compact(doc.querySelector('meta[name=description]')?.getAttribute('content')) ||
      bodyText(doc.querySelector('article p,main p')), attachments: [], course: '', rawDueText: '' }]
  }

  async function waitForItems(doc, href, { auto = false, selection = '', timeoutMs = 1500, signal, currentHref = () => href } = {}) {
    const source = sourceFor(href)
    const stopAt = Date.now() + Math.max(0, Math.min(timeoutMs, 1500))
    while (!signal?.aborted && currentHref() === href) {
      const remaining = stopAt - Date.now()
      // Automatic capture gives all cards in the panel time to load. A manual
      // preview can finish early and retries across late, accessible iframes.
      if (!source || !auto || remaining <= 0) {
        const items = extractItems(doc, href, { auto, selection })
        if (!source || remaining <= 0 || (items.length && items.every(item => item.rawDueText))) return items
      }
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, auto ? remaining : Math.min(remaining, 100))
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
    return []
  }

  const publicTags = new Set('html body main nav div section article aside header footer h1 h2 h3 h4 h5 h6 ol ul li table caption thead tbody tfoot tr th td dl dt dd span p a label time strong b em small iframe input button form bb-assignment bb-document bb-stream-entry bb-activity-stream-item bb-attachment'.split(' '))
  const classWords = new Set('activity activities analytics assessment assign assignment attachment attachments bb body breadcrumb card close closes closing column content course date dates deadline description detail details document due entry event file footer header heading headings item label list main name open opens outline page panel quiz region row status stream submission summary table time timeline title ultra upcoming'.split(' '))
  const publicClasses = new Set('activity-dates activity-description breadcrumb coursename due-date dueDate fileuploadsubmission generaltable js-title page-header-headings submissionstatus submissionstatustable'.split(' '))
  const publicDataKeys = new Set('analytics-id attachment automation-id bbtype due-date event-id region stream-entry-id test-id testid'.split(' '))
  const publicHeadings = ['Activity Stream', 'Course Content', 'Assignments', 'Assessment', 'Assignment', 'Submission status', 'Timeline', '活动时间线', '课程内容', '提交状态']
  const publicDateLabels = ['Due date', 'Due', 'Deadline', 'Closes', 'Close', '截止时间', '截止日期', '关闭时间', '关闭日期', '到期时间', '应交时间']
  function structuralLabel(node) {
    if (!node.matches('h1,h2,h3,h4,h5,h6,th,dt,label,span,p,div') || node.children.length > 1) return ''
    const value = compact(node.textContent, 100)
    const lower = value.toLowerCase()
    const heading = publicHeadings.find(text => lower === text.toLowerCase())
    if (heading) return heading
    return publicDateLabels.find(text => {
      const prefix = text.toLowerCase()
      const tail = lower.slice(prefix.length).trim()
      return lower.startsWith(prefix) && (!tail || /^[:：\d]/.test(tail))
    }) || ''
  }

  function debugSnapshot(doc, href) {
    const frames = pageDocuments(doc, href).map(({ doc: page, depth }) => {
      const nodes = []
      const nodeIndices = new Map()
      for (const node of rows(page, 'main,nav,section,article,aside,header,h1,h2,h3,h4,h5,h6,table,tr,th,td,dt,dd,time,label,iframe,[class],[data-region],[data-testid],[data-test-id],[data-analytics-id],[data-automation-id],[data-due-date]').slice(0, 1500)) {
        const name = node.localName.toLowerCase()
        const rawClasses = Array.from(node.classList).slice(0, 20)
        const classes = rawClasses.filter(value => publicClasses.has(value) || (
          value.length <= 64 && value.split(/[-_]+/).every(word => classWords.has(word))))
        const rawKeys = node.getAttributeNames().filter(key => key.startsWith('data-')).slice(0, 20)
        const dataKeys = rawKeys.filter(key => publicDataKeys.has(key.slice(5)) || (
          key.length <= 64 && key.slice(5).split('-').every(word => classWords.has(word))))
        const label = structuralLabel(node)
        const semantic = /^(?:main|nav|section|article|aside|header|h[1-6]|table|tr|th|td|dt|dd|time|label|iframe)$/.test(name)
        if (!semantic && !classes.length && !dataKeys.length && !label) continue
        const record = { tag: publicTags.has(name) ? name : 'custom' }
        const parent = nodeIndices.get(node.parentElement)
        if (parent != null) record.parent = parent
        if (classes.length) record.classes = classes
        if (dataKeys.length) record.dataKeys = dataKeys
        if (rawClasses.length > classes.length) record.redactedClasses = rawClasses.length - classes.length
        if (rawKeys.length > dataKeys.length) record.redactedDataKeys = rawKeys.length - dataKeys.length
        if (label) record.label = label
        nodeIndices.set(node, nodes.length)
        nodes.push(record)
        if (nodes.length >= 80) break
      }
      return { depth, nodes }
    })
    return { version: 1, source: sourceFor(href) || 'web-clip', frames }
  }

  globalThis.MattieExtractors = Object.freeze({ extractItems, sourceFor, waitForItems, debugSnapshot })
})()
