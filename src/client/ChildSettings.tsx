import { useEffect, useState } from 'react'
import {
  Button, Checkbox, IconChevronDownOutlineRegular, IconSearchOutlineRegular, Input, Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  isGptModel, isServiceTier, SERVICE_TIERS, type SubagentCatalog, type SubagentRule, type SubagentSettings,
} from '../protocol.ts'
import type { NearTokenSectionInjected } from './NearTokenSection.tsx'
import css from './NearTokenSection.module.css'
import styles from './ChildSettings.module.css'

type Model = SubagentCatalog['models'][number]
type Translate = NearTokenSectionInjected['t']
const empty: SubagentRule = {
  selectable: false, sameModel: 'inherit', groupRef: '', tier: 'default', effort: '',
  groups: [], tiers: [], efforts: [],
}

/** Render one thrown value as the message the page shows. */
function messageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The draft lives above the filtered list so searching and collapsing never discards edits. */
export function ChildSettings({ api, t }: NearTokenSectionInjected) {
  const [open, setOpen] = useState(false)
  const [catalog, setCatalog] = useState<SubagentCatalog>()
  const [draft, setDraft] = useState<SubagentSettings>()
  const [failure, setFailure] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!open || catalog || failure !== undefined) return
    let live = true
    api.subagents().then(result => {
      if (live) setCatalog(result)
    }, error => {
      if (live) setFailure(messageText(error))
    })
    return () => { live = false }
  }, [open, api, catalog, failure])

  async function save() {
    if (!draft || busy) return
    setBusy(true)
    setFailure(undefined)
    try {
      setCatalog(await api.saveSubagents(draft))
      setDraft(undefined)
      setSaved(true)
    } catch (error) {
      setFailure(messageText(error))
    } finally {
      setBusy(false)
    }
  }

  const settings = draft ?? catalog?.settings
  const entries = new Map(catalog?.models.map(entry => [entry.model, entry]))
  // Keep retired models visible for removal, without offering them as new choices.
  const names = new Set([...entries.keys(), ...Object.keys(settings?.models ?? {})])
  const visible = [...names].filter(model => model.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <section className={css.card}>
      <button type="button" className={css.cardToggle} aria-expanded={open}
        aria-label={t(open ? 'card.collapse' : 'card.expand')} onClick={() => setOpen(!open)}>
        <span className={css.cardTitle}>{t('child.title')}</span>
        <span className={css.count}>{draft ? t('images.dirty') : ''}</span>
        <IconChevronDownOutlineRegular className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron} size={14} />
      </button>
      {open && <div className={css.cardBody}>
        {failure !== undefined && <p role="alert" className={css.notice}>{t('child.error', { message: failure })}</p>}
        {!settings ? (failure === undefined ? <p className={css.hint}>{t('whitelist.loading')}</p>
          : <Button variant="outline" size="sm" onClick={() => setFailure(undefined)}>{t('child.retry')}</Button>) : (
          <fieldset className={styles.editor} disabled={busy}>
            <div className={css.settingRow}>
              <span className={css.settingLabel}>{t('child.enabled')}</span>
              <Switch checked={settings.enabled} label={t('child.enabled')}
                onChange={next => { setSaved(false); setDraft({ ...settings, enabled: next }) }} />
            </div>
            <p className={css.hint}>{t('child.policy')}</p>
            <Input type="search" icon={<IconSearchOutlineRegular size={14} />} className={css.searchInput}
              placeholder={t('whitelist.search')} aria-label={t('whitelist.search')} value={query}
              onChange={event => setQuery(event.target.value)} />
            <div className={css.toolbar}>
              <span className={css.count}>{t('whitelist.count', { total: String(visible.length) })}</span>
            </div>
            <div className={styles.list}>
              {visible.length === 0 && <p className={css.hint}>{t(names.size ? 'whitelist.noMatch' : 'whitelist.empty')}</p>}
              {visible.map(model => (
                <ModelRule key={model} model={model} entry={entries.get(model)} t={t}
                  rule={Object.hasOwn(settings.models, model) ? settings.models[model] : undefined}
                  update={next => {
                    setSaved(false)
                    const models = next ? { ...settings.models, [model]: next } : { ...settings.models }
                    if (!next) delete models[model]
                    setDraft({ ...settings, models })
                  }} />
              ))}
            </div>
            <div className={css.toolbar}>
              <Button variant="primary" size="sm" disabled={busy || !draft} onClick={() => { void save() }}>
                {t(busy ? 'images.saving' : 'link.save')}
              </Button>
              <span className={css.hint} aria-live="polite">{draft ? t('images.dirty') : saved ? t('child.saved') : ''}</span>
            </div>
          </fieldset>
        )}
      </div>}
    </section>
  )
}

interface RuleProps {
  model: string
  entry?: Model
  rule?: SubagentRule
  update: (next?: SubagentRule) => void
  t: Translate
}

function ModelRule({ model, entry, rule, update, t }: RuleProps) {
  const [open, setOpen] = useState(false)
  const current = rule ?? empty
  const change = (patch: Partial<SubagentRule>) => update({ ...current, ...patch })
  const groups = entry?.groups.map(group => ({ value: group.ref, label: `${group.ref} · ${group.name} · ${group.ratio}×` })) ?? []
  const tiers = isGptModel(model) ? SERVICE_TIERS.map(value => ({ value, label: t(`serviceTier.${value}`) })) : []
  const efforts = entry?.efforts.map(value => ({ value, label: value })) ?? []
  const missing = (value: string) => t('child.missing', { value })

  function select(label: string, value: string, options: { value: string; label: string }[], choose: (next: string) => void) {
    return <label className={styles.field}>
      {label}
      <select className={css.selectInput} value={value} onChange={event => choose(event.target.value)}>
        {!options.some(option => option.value === value) && <option disabled value={value}>{missing(value)}</option>}
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  }

  function permissions(key: 'groups' | 'tiers' | 'efforts', label: string, options: { value: string; label: string }[]) {
    const selected = current[key]
    const stale = selected.filter(value => !options.some(option => option.value === value))
    if (!options.length && !stale.length) return null
    return <fieldset className={styles.choices}>
      <legend>{label}</legend>
      {[...options, ...stale.map(value => ({ value, label: missing(value) }))].map(option => {
        const checked = selected.includes(option.value)
        return <Checkbox key={option.value} checked={checked} label={option.label}
          onChange={() => change({ [key]: checked ? selected.filter(item => item !== option.value) : [...selected, option.value] })} />
      })}
    </fieldset>
  }

  return <div className={styles.row}>
    <button type="button" className={css.cardToggle} aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className={styles.name}>{entry ? model : missing(model)}</span>
      <span className={css.count}>{current.groupRef || t('child.none')}</span>
      <IconChevronDownOutlineRegular className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron} size={14} />
    </button>
    {open && <div className={styles.body}>
      {entry && <>
        {select(t('child.same'), current.sameModel, [
          { value: 'inherit', label: t('child.inherit') }, { value: 'defaults', label: t('child.defaults') },
        ], next => change({ sameModel: next === 'defaults' ? 'defaults' : 'inherit' }))}
        {select(t('child.group'), current.groupRef, [{ value: '', label: t('child.none') }, ...groups], groupRef => change({ groupRef }))}
        {!current.groupRef && (current.sameModel === 'defaults' || current.selectable) && <p className={css.notice}>{t('child.required')}</p>}
        {tiers.length > 0 && select(t('child.tier'), current.tier, tiers, tier => { if (isServiceTier(tier)) change({ tier }) })}
        {(efforts.length > 0 || current.effort) && select(t('child.effort'), current.effort,
          [{ value: '', label: t('child.adapter') }, ...efforts], effort => change({ effort }))}
        <Checkbox label={t('child.select')} disabled={!entry.dshAllowed && !current.selectable} checked={current.selectable}
          onChange={() => change({ selectable: !current.selectable })} />
        {!entry.dshAllowed && <p className={css.hint}>{t('child.restricted')}</p>}
        <span className={css.settingLabel}>{t('child.permissions')}</span>
        {permissions('groups', t('menu.group'), groups)}
        {permissions('tiers', t('menu.serviceTier'), tiers)}
        {permissions('efforts', t('menu.effort'), efforts)}
      </>}
      {rule && <div><Button variant="ghost" size="sm" onClick={() => update()}>{t('child.remove')}</Button></div>}
    </div>}
  </div>
}
