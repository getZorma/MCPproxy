'use client';

import {
  Alert,
  Checkbox,
  Disclosure,
  FieldError,
  Fieldset,
  Input,
  Label,
  Radio,
  RadioGroup,
  TextArea,
  TextField,
} from '@heroui/react';
import { ChevronDown, TriangleAlert } from 'lucide-react';
import { insecureTlsWarning, type TlsFormValue } from '@/lib/ui/tls';
import { useState } from 'react';

export type { TlsFormValue } from '@/lib/ui/tls';

export const DEFAULT_TLS_VALUE: TlsFormValue = {
  mode: 'system',
  caPem: '',
  fingerprintSha256: '',
  acknowledgedInsecure: false,
};

export interface ConnectionSecurityFieldsetProps {
  value: TlsFormValue;
  onChange: (value: TlsFormValue) => void;
  /** Host of the upstream URL, named in the insecure warning. */
  host: string;
  /** Errors keyed `caPem`, `fingerprintSha256`, `acknowledgedInsecure` (see `validateTls`). */
  errors?: Record<string, string>;
  isDisabled?: boolean;
}

/**
 * Upstream TLS verification for one server. `system` is the default; `insecure` is tucked into a
 * collapsed "Dangerous" area and needs an explicit acknowledgement.
 */
export function ConnectionSecurityFieldset({
  value,
  onChange,
  host,
  errors = {},
  isDisabled,
}: ConnectionSecurityFieldsetProps) {
  const [dangerOpen, setDangerOpen] = useState(value.mode === 'insecure');
  const safeMode = value.mode === 'insecure' ? null : value.mode;

  return (
    <Fieldset className="flex flex-col gap-4 rounded-xl border border-border p-4">
      <Fieldset.Legend className="px-1 text-sm font-semibold">Connection security</Fieldset.Legend>
      <p className="text-sm text-muted">
        How the gateway checks the TLS certificate of {host || 'this server'}. Plain http:// is not
        supported.
      </p>

      <RadioGroup
        aria-label="Certificate verification"
        value={safeMode}
        onChange={(mode) => onChange({ ...value, mode: mode as TlsFormValue['mode'] })}
        isDisabled={isDisabled}
        className="gap-3"
      >
        <Radio value="system">
          <Radio.Content>
            <Radio.Control>
              <Radio.Indicator />
            </Radio.Control>
            <span className="font-medium">System trust store</span>
          </Radio.Content>
          <p className="ml-6 text-xs text-muted">
            Default. Use this when the server has a certificate from a public or already trusted
            authority.
          </p>
        </Radio>

        <Radio value="custom_ca">
          <Radio.Content>
            <Radio.Control>
              <Radio.Indicator />
            </Radio.Control>
            <span className="font-medium">Custom CA certificate</span>
          </Radio.Content>
          <p className="ml-6 text-xs text-muted">
            For a private certificate authority. Hostname and expiry are still checked.
          </p>
        </Radio>
        {value.mode === 'custom_ca' ? (
          <TextField
            className="ml-6"
            value={value.caPem}
            onChange={(caPem) => onChange({ ...value, caPem })}
            isInvalid={Boolean(errors.caPem)}
            isRequired
          >
            <Label>CA certificate (PEM)</Label>
            <TextArea
              rows={6}
              spellCheck={false}
              placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'}
              className="font-mono text-xs"
            />
            <FieldError>{errors.caPem}</FieldError>
          </TextField>
        ) : null}

        <Radio value="pinned">
          <Radio.Content>
            <Radio.Control>
              <Radio.Indicator />
            </Radio.Control>
            <span className="font-medium">Pinned certificate fingerprint</span>
          </Radio.Content>
          <p className="ml-6 text-xs text-muted">
            Accept exactly one certificate, for self-signed servers. Replace the fingerprint when
            the certificate is renewed.
          </p>
        </Radio>
        {value.mode === 'pinned' ? (
          <TextField
            className="ml-6"
            value={value.fingerprintSha256}
            onChange={(fingerprintSha256) => onChange({ ...value, fingerprintSha256 })}
            isInvalid={Boolean(errors.fingerprintSha256)}
            isRequired
          >
            <Label>SHA-256 fingerprint</Label>
            <Input
              placeholder="AA:BB:CC:… (64 hexadecimal characters)"
              spellCheck={false}
              className="font-mono text-xs"
            />
            <FieldError>{errors.fingerprintSha256}</FieldError>
          </TextField>
        ) : null}
      </RadioGroup>

      <Disclosure
        isExpanded={dangerOpen}
        onExpandedChange={setDangerOpen}
        className="rounded-lg border border-danger/40"
      >
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-danger outline-none focus-visible:ring-2 focus-visible:ring-focus">
            <TriangleAlert className="size-4" aria-hidden />
            Dangerous
            <Disclosure.Indicator className="ml-auto">
              <ChevronDown className="size-4" aria-hidden />
            </Disclosure.Indicator>
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <div className="flex flex-col gap-3 px-3 pb-3">
            <RadioGroup
              aria-label="Disable certificate verification"
              value={value.mode === 'insecure' ? 'insecure' : null}
              onChange={() => onChange({ ...value, mode: 'insecure' })}
              isDisabled={isDisabled}
            >
              <Radio value="insecure">
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  <span className="font-medium">Do not verify the certificate</span>
                </Radio.Content>
              </Radio>
            </RadioGroup>
            {value.mode === 'insecure' ? (
              <>
                <Alert status="danger">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Title>Certificate verification is off</Alert.Title>
                    <Alert.Description>{insecureTlsWarning(host)}</Alert.Description>
                  </Alert.Content>
                </Alert>
                <Checkbox
                  isSelected={value.acknowledgedInsecure}
                  onChange={(acknowledgedInsecure) => onChange({ ...value, acknowledgedInsecure })}
                  isInvalid={Boolean(errors.acknowledgedInsecure)}
                  isRequired
                >
                  <Checkbox.Content>
                    <Checkbox.Control>
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                    I understand the risk and want to disable verification for this server.
                  </Checkbox.Content>
                  <FieldError>{errors.acknowledgedInsecure}</FieldError>
                </Checkbox>
              </>
            ) : null}
          </div>
        </Disclosure.Content>
      </Disclosure>
    </Fieldset>
  );
}
