export default function OrderRemarksDisclosure({ remarks }: { remarks: string }) {
  if (!remarks) return null;
  return (
    <details className="mt-1 max-w-72 text-xs text-gray-600">
      <summary className="cursor-pointer font-semibold text-brand-600">Order Remarks</summary>
      <p className="mt-1 whitespace-pre-wrap break-words leading-5">{remarks}</p>
    </details>
  );
}
