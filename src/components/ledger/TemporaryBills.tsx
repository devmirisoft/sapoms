'use client'

import axios from 'axios'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import DateInput from '@/components/ui/date-input'
import { showToast } from '@/components/ui/toast'
import type { TemporaryBillItem, TemporaryBillProduct } from '@/lib/temporaryBill'
import type { LedgerBill } from './DealerBillsPanel'

type UploadedPdf = { name: string; publicId: string; url: string }
type Draft = {
  id: string
  revision: number
  files: Pick<UploadedPdf, 'name' | 'publicId'>[]
  items: TemporaryBillItem[]
}
type DialogState = { mode: 'edit' | 'finalize'; draft: Draft }

export const temporaryBillButton = 'rounded-lg border border-brand-200 px-3 py-2 text-xs font-semibold text-brand-700 hover:bg-brand-50'
const inputClass = 'w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500'
const primary = 'rounded-lg bg-brand-600 px-3 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50'

function message(error: unknown, fallback: string) {
  return axios.isAxiosError(error) ? error.response?.data?.message || fallback : fallback
}

function DraftPdfs({ dealerId, draft, files = draft.files }: { dealerId: string; draft: Draft; files?: Draft['files'] }) {
  return (
    <ul className="flex flex-wrap gap-2 text-xs">
      {files.map((file) => (
        <li key={file.publicId}>
          <a className="underline text-brand-700" target="_blank" rel="noreferrer"
            href={`/api/ledger/${encodeURIComponent(dealerId)}/bill-pdf/download?${new URLSearchParams({
              draftId: draft.id, index: String(draft.files.findIndex((entry) => entry.publicId === file.publicId)), mode: 'inline',
            })}`}>
            {file.name}
          </a>
        </li>
      ))}
    </ul>
  )
}

export function BillProductDetails({ items }: { items?: TemporaryBillItem[] }) {
  if (!items?.length) return null
  return (
    <details className="mt-1 text-xs font-normal text-gray-700">
      <summary className="cursor-pointer text-brand-700">Product lines ({items.length})</summary>
      <ul className="mt-1 space-y-1">
        {items.map((item) => (
          <li key={item.variantId}>
            {item.productName}{item.catalogueNumber && ` (${item.catalogueNumber})`} - {item.quantityPacks} packs - {item.quantityPacks * item.packSize} pieces
          </li>
        ))}
      </ul>
    </details>
  )
}

function TemporaryBillDialog({ title, onClose, busy, children }: { title: string; onClose: () => void; busy: boolean; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  return (
    <dialog
      ref={dialog}
      aria-labelledby="temporary-bill-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-xl bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40"
    >
      <h2 id="temporary-bill-title" className="mb-4 text-lg font-semibold">{title}</h2>
      {children}
    </dialog>
  )
}

function EditTemporaryBill({ dealerId, dealerName, draft, endpoint, onClose, onSaved }: {
  dealerId: string
  dealerName?: string
  draft?: Draft
  endpoint: string
  onClose: () => void
  onSaved: () => void
}) {
  const [lines, setLines] = useState(() => (draft?.items ?? []).map((item) => ({ ...item, quantity: String(item.quantityPacks) })))
  const [files, setFiles] = useState<File[]>([])
  const [kept, setKept] = useState(draft?.files ?? [])
  const [uploaded, setUploaded] = useState<UploadedPdf[] | null>(null)
  const [query, setQuery] = useState('')
  const [term, setTerm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const requestKey = useRef<string | null>(null)
  const quantities = useRef(new Map<string, HTMLInputElement>())

  useEffect(() => {
    const timeout = setTimeout(() => setTerm(query.trim()), 200)
    return () => clearTimeout(timeout)
  }, [query])
  const products = useQuery({
    queryKey: ['temporary-bill-products', dealerId, term],
    enabled: term.length >= 2,
    queryFn: async ({ signal }) => (await axios.get<{ data: TemporaryBillProduct[] }>(endpoint, { params: { q: term }, signal })).data.data,
  })

  function selectProduct(product: TemporaryBillProduct) {
    if (!lines.some(({ variantId }) => product.variantId === variantId)) setLines([...lines, { ...product, quantityPacks: 1, quantity: '1' }])
    setQuery('')
    setTerm('')
    requestAnimationFrame(() => quantities.current.get(product.variantId)?.focus())
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    if (!lines.length || !kept.length && !files.length) {
      setError('Add a product and attach an invoice PDF.')
      return
    }
    if (kept.length + files.length > 10) {
      setError('Keep at most 10 invoice PDFs.')
      return
    }
    setError('')
    setBusy(true)
    try {
      let attachments = uploaded
      if (!attachments && files.length) {
        const form = new FormData()
        files.forEach((file) => form.append('files', file))
        attachments = (await axios.post<{ files: UploadedPdf[] }>(`/api/ledger/${encodeURIComponent(dealerId)}/bill-pdf`, form)).data.files
        setUploaded(attachments)
      }
      const entry = {
        items: lines.map(({ variantId, quantity }) => ({ variantId, quantityPacks: Number(quantity) })),
        keepPdfIds: kept.map(({ publicId }) => publicId),
        pdfFiles: attachments ?? [],
      }
      if (draft) {
        await axios.patch(endpoint, { ...entry, draftId: draft.id, revision: draft.revision })
      } else {
        requestKey.current ??= window.crypto.randomUUID()
        await axios.post(endpoint, { ...entry, requestKey: requestKey.current })
      }
      onSaved()
    } catch (error) {
      setError(message(error, 'Could not save the temporary bill.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <TemporaryBillDialog title={draft ? `Edit temporary bill TMP-${draft.id}` : 'Create Temporary Bill'} onClose={onClose} busy={busy}>
      {dealerName && <p className="mb-3 text-sm text-gray-600">{dealerName}</p>}
      <form onSubmit={save} className="space-y-4">
        <fieldset disabled={busy} className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium" htmlFor="temporary-bill-product-search">Find a product</label>
            <input id="temporary-bill-product-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder="Name, SKU, or catalogue number" className={inputClass} maxLength={100} autoComplete="off" />
            {term.length >= 2 && term === query.trim() && (
              <div className="mt-1 max-h-40 overflow-y-auto rounded-lg border border-gray-200 text-sm">
                {products.isFetching && <p className="p-2 text-gray-600">Searching products...</p>}
                {products.isError && <p className="p-2 text-red-700">Product search failed. Change the search to retry.</p>}
                {products.isSuccess && products.data.length === 0 && <p className="p-2 text-gray-600">No matching products.</p>}
                {products.data?.map((product) => (
                  <button type="button" key={product.variantId} onClick={() => selectProduct(product)}
                    className="block w-full px-3 py-2 text-left hover:bg-gray-50">
                    {product.productName} - {product.catalogueNumber || product.sku || 'No catalogue number'} - {product.packSize} per pack
                  </button>
                ))}
              </div>
            )}
          </div>
          {lines.length > 0 && (
            <ul className="divide-y divide-gray-100">
              {lines.map((line) => (
                <li key={line.variantId} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="break-words font-medium">{line.productName}{line.catalogueNumber && ` - ${line.catalogueNumber}`}</p>
                    <p className="text-xs text-gray-600">{line.packSize} per pack - {Number(line.quantity) * line.packSize} pieces</p>
                  </div>
                  <label className="w-24 text-xs">Packs
                    <input
                      ref={(node) => { if (node) quantities.current.set(line.variantId, node); else quantities.current.delete(line.variantId) }}
                      aria-label={`Packs for ${line.productName} ${line.catalogueNumber}`}
                      type="number" step="1" min="1" max="2147483647" required className={inputClass} value={line.quantity}
                      onChange={(event) => setLines(lines.map((item) => item.variantId === line.variantId ? { ...item, quantity: event.target.value } : item))}
                    />
                  </label>
                  <button type="button" aria-label={`Remove ${line.productName} ${line.catalogueNumber}`} className="text-xs text-red-700"
                    onClick={() => setLines(lines.filter((item) => item.variantId !== line.variantId))}>Remove</button>
                </li>
              ))}
            </ul>
          )}
          <div>
            {draft && kept.length > 0 && (
              <ul className="mb-2 space-y-1">
                {kept.map((file) => (
                  <li key={file.publicId} className="flex items-center gap-3">
                    <DraftPdfs dealerId={dealerId} draft={draft} files={[file]} />
                    <button type="button" className="text-xs text-red-700" aria-label={`Remove ${file.name}`}
                      onClick={() => setKept(kept.filter(({ publicId }) => publicId !== file.publicId))}>Remove</button>
                  </li>
                ))}
              </ul>
            )}
            <label className="block text-sm font-medium">Invoice PDF
              <input type="file" multiple accept=".pdf,application/pdf" className="mt-1 block w-full text-sm"
                required={kept.length === 0}
                onChange={(event) => { setFiles(Array.from(event.target.files ?? [])); setUploaded(null) }} />
            </label>
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={temporaryBillButton}>Cancel</button>
          <button disabled={busy} className={primary}>{busy ? 'Saving...' : 'Save Temporary Bill'}</button>
        </div>
      </form>
    </TemporaryBillDialog>
  )
}

function FinalizeTemporaryBill({ draft, endpoint, onClose, onFinalized }: {
  draft: Draft
  endpoint: string
  onClose: () => void
  onFinalized: (bill: LedgerBill) => void
}) {
  const [billNumber, setBillNumber] = useState('')
  const [billDate, setBillDate] = useState('')
  const [billAmount, setBillAmount] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function finalize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const response = await axios.put<{ data: LedgerBill }>(endpoint, { draftId: draft.id, revision: draft.revision, billNumber, billDate, billAmount })
      onFinalized(response.data.data)
    } catch (error) {
      setError(message(error, 'Could not finalize the temporary bill.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <TemporaryBillDialog title={`Finalize temporary bill TMP-${draft.id}`} onClose={onClose} busy={busy}>
      <form onSubmit={finalize} className="space-y-4">
        <fieldset disabled={busy} className="space-y-3">
          <label className="block text-sm font-medium">Invoice number
            <input required maxLength={60} value={billNumber} onChange={(event) => setBillNumber(event.target.value)} className={inputClass} />
          </label>
          <label className="block text-sm font-medium">Invoice date
            <DateInput required value={billDate} onChange={(event) => setBillDate(event.target.value)} className={inputClass} />
          </label>
          <label className="block text-sm font-medium">Invoice total (INR, GST included)
            <input required type="text" inputMode="decimal" value={billAmount} onChange={(event) => setBillAmount(event.target.value)} className={inputClass} />
          </label>
        </fieldset>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={temporaryBillButton}>Cancel</button>
          <button disabled={busy} className={primary}>{busy ? 'Finalizing...' : 'Finalize Invoice'}</button>
        </div>
      </form>
    </TemporaryBillDialog>
  )
}

export function TemporaryBills({ dealerId, dealerName, creating, onCloseCreate, onFinalized }: {
  dealerId: string
  dealerName?: string
  creating: boolean
  onCloseCreate: () => void
  onFinalized: (bill: LedgerBill) => void
}) {
  const [opened, setOpened] = useState<DialogState | null>(null)
  const queryClient = useQueryClient()
  const endpoint = `/api/ledger/${encodeURIComponent(dealerId)}/temporary-bills`
  const queryKey = ['temporary-ledger-bills', dealerId]
  const drafts = useQuery({
    queryKey,
    queryFn: async () => (await axios.get<{ data: Draft[] }>(endpoint)).data.data,
  })

  function refreshList() {
    void queryClient.invalidateQueries({ queryKey })
  }

  return (
    <section aria-label="Temporary Bills" className="border-b border-gray-100 px-4 py-3">
      <h3 className="text-sm font-semibold text-gray-900">Temporary Bills</h3>
      {drafts.isPending && <p className="mt-1 text-xs text-gray-500">Loading temporary bills...</p>}
      {drafts.isError && (
        <p className="mt-1 text-xs text-red-700">Could not load temporary bills. <button className="underline" type="button" onClick={refreshList}>Retry</button></p>
      )}
      {drafts.data?.length === 0 && <p className="mt-1 text-xs text-gray-500">No temporary bills.</p>}
      <ul className="divide-y divide-gray-100">
        {drafts.data?.map((draft) => (
          <li key={draft.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <div>
              <p className="font-medium">TMP-{draft.id} - {draft.items.length} {draft.items.length === 1 ? 'product' : 'products'}</p>
              <DraftPdfs dealerId={dealerId} draft={draft} />
            </div>
            <div className="flex gap-2">
              <button type="button" className={temporaryBillButton} onClick={() => setOpened({ mode: 'edit', draft })}>Edit</button>
              <button type="button" className={temporaryBillButton} onClick={() => setOpened({ mode: 'finalize', draft })}>Finalize</button>
            </div>
          </li>
        ))}
      </ul>
      {creating && <EditTemporaryBill dealerId={dealerId} dealerName={dealerName} endpoint={endpoint} onClose={onCloseCreate}
        onSaved={() => { onCloseCreate(); refreshList(); showToast('success', 'Temporary bill saved') }} />}
      {opened?.mode === 'edit' && <EditTemporaryBill draft={opened.draft} dealerId={dealerId} dealerName={dealerName} endpoint={endpoint}
        onClose={() => { setOpened(null); refreshList() }}
        onSaved={() => { setOpened(null); refreshList(); showToast('success', 'Temporary bill updated') }} />}
      {opened?.mode === 'finalize' && <FinalizeTemporaryBill draft={opened.draft} endpoint={endpoint}
        onClose={() => { setOpened(null); refreshList() }} onFinalized={(bill) => {
          setOpened(null)
          queryClient.setQueryData<Draft[]>(queryKey, (current) => current?.filter(({ id }) => id !== opened.draft.id))
          refreshList()
          onFinalized(bill)
          showToast('success', 'Invoice finalized')
        }} />}
    </section>
  )
}
