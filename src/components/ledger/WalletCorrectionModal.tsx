'use client'

import { FormEvent, useEffect, useState } from 'react'
import axios from 'axios'
import { X } from 'lucide-react'
import DateInput from '@/components/ui/date-input'
import { showToast } from '@/components/ui/toast'

type Payment = {
  id: string
  amount: number
  paymentDate: string
  mode: string
  reference: string
  correction: { status: 'PENDING' | 'APPROVED' | 'REJECTED'; amount: number; reviewNote: string } | null
}

const rupees = (value: number) => `Rs. ${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const inputClass = 'mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm'

/** The accountant's fix to an advance dealer's wallet payment; Admin approves before the wallet moves. */
export default function WalletCorrectionModal({ dealerId, onClose }: { dealerId: string; onClose: () => void }) {
  const [payments, setPayments] = useState<Payment[] | null>(null)
  const [picked, setPicked] = useState<Payment | null>(null)
  const [direction, setDirection] = useState<'deduct' | 'add'>('deduct')
  const [change, setChange] = useState('')
  const [date, setDate] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const url = `/api/ledger/${encodeURIComponent(dealerId)}/payment-corrections`

  useEffect(() => {
    axios.get(url)
      .then((res) => setPayments(res.data.data))
      .catch((error) => {
        setPayments([])
        showToast('error', error.response?.data?.message || 'Unable to load payments')
      })
  }, [url])

  const corrected = picked
    ? Math.round((picked.amount + (direction === 'add' ? 1 : -1) * Number(change || 0)) * 100) / 100
    : 0

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!picked || !date || !reason.trim() || corrected < 0) {
      showToast('error', corrected < 0 ? 'A deduction cannot be more than the payment' : 'Pick a payment, date and reason')
      return
    }
    setSaving(true)
    try {
      await axios.post(url, { paymentId: picked.id, amount: corrected, paymentDate: date, reason: reason.trim() })
      showToast('success', 'Correction sent to Admin for approval')
      onClose()
    } catch (error: any) {
      showToast('error', error.response?.data?.message || 'Could not send the correction')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={submit} className="max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-900">Correct Payment</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X className="h-5 w-5 text-gray-500" /></button>
        </div>
        <p className="text-sm text-gray-500">Admin approves the correction before the wallet changes.</p>

        {payments === null && <p className="text-sm text-gray-400">Loading…</p>}
        {payments?.length === 0 && <p className="text-sm text-gray-500">No wallet payments to correct.</p>}
        <div className="max-h-48 space-y-2 overflow-y-auto">
          {payments?.map((row) => {
            const pending = row.correction?.status === 'PENDING'
            return (
              <label key={row.id} className="flex gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm">
                <input type="radio" name="payment" disabled={pending} checked={picked?.id === row.id}
                  onChange={() => { setPicked(row); setDate(row.paymentDate); setChange('') }} />
                <span>
                  <span className="block font-semibold text-gray-900">{rupees(row.amount)} · {row.paymentDate.split('-').reverse().join('/')}</span>
                  <span className="block text-xs text-gray-500">{[row.mode, row.reference].filter(Boolean).join(' · ')}</span>
                  {row.correction && (
                    <span className="block text-xs text-amber-700">
                      {pending ? `Correction to ${rupees(row.correction.amount)} awaiting Admin` : `Last correction ${row.correction.status.toLowerCase()}${row.correction.reviewNote ? `: ${row.correction.reviewNote}` : ''}`}
                    </span>
                  )}
                </span>
              </label>
            )
          })}
        </div>

        {picked && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <label className="text-sm font-medium text-gray-700">
                Change
                <select value={direction} onChange={(event) => setDirection(event.target.value as 'deduct' | 'add')} className={inputClass}>
                  <option value="deduct">Deduct</option>
                  <option value="add">Add</option>
                </select>
              </label>
              <label className="text-sm font-medium text-gray-700">
                Amount
                <input type="number" min="0" step="0.01" value={change} onChange={(event) => setChange(event.target.value)} className={inputClass} placeholder="0" />
              </label>
            </div>
            <p className={`text-sm font-semibold ${corrected < 0 ? 'text-red-600' : 'text-gray-900'}`}>
              Payment becomes {rupees(corrected)} (was {rupees(picked.amount)})
            </p>
            <label className="block text-sm font-medium text-gray-700">
              Payment date
              <DateInput value={date} onChange={(event) => setDate(event.target.value)} className={inputClass} />
            </label>
            <label className="block text-sm font-medium text-gray-700">
              Reason
              <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} className={inputClass} required />
            </label>
            <button type="submit" disabled={saving} className="w-full rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60">
              {saving ? 'Sending…' : 'Send to Admin'}
            </button>
          </>
        )}
      </form>
    </div>
  )
}
