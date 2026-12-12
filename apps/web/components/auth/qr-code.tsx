import { qrPath } from '@/lib/ui/qr';

export interface QrCodeProps {
  /** Text to encode, e.g. an `otpauth://` URI. Rendered server-side; never sent to a third party. */
  value: string;
  /** Accessible description of what the code contains. */
  label: string;
  className?: string;
}

/** A QR code as inline SVG. Always dark on white, so authenticator apps scan it in both themes. */
export function QrCode({ value, label, className }: QrCodeProps) {
  const { size, d } = qrPath(value);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className={className ?? 'size-48 rounded-lg border border-border'}
    >
      <rect width={size} height={size} className="fill-white" />
      <path d={d} className="fill-black" />
    </svg>
  );
}
