import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';

export interface WalletAddressInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> {
  /** The wallet address value (controlled). */
  value: string;
  /** Called when the user legitimately changes the value. */
  onChange?: (value: string) => void;
  /** When true, the field is generated/read-only and must not be mutated by the user or autofill. */
  readOnly?: boolean;
  /** Optional label for accessibility. */
  label?: string;
  /** Optional expected address used to validate the final value before submission. */
  expectedAddress?: string;
  /** Called when a mismatch is detected. */
  onMismatch?: (message: string) => void;
  /** Called when an unauthorized mutation attempt is detected and reverted. */
  onMutationBlocked?: (reason: string) => void;
}

export interface WalletAddressInputHandle {
  /** Returns true if the current value matches the expected address (or no expectation set). */
  validate: () => boolean;
  /** Returns the current mismatch message, if any. */
  getMismatchMessage: () => string | null;
  /** Resets the mismatch state. */
  clearMismatch: () => void;
  /** Focuses the underlying input. */
  focus: () => void;
}

const ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$|^[a-zA-Z0-9]{26,64}$/;

function normalizeAddress(value: string): string {
  return value.trim();
}

function isValidAddressShape(value: string): boolean {
  return ADDRESS_PATTERN.test(normalizeAddress(value));
}

const WalletAddressInput = forwardRef<WalletAddressInputHandle, WalletAddressInputProps>(
  function WalletAddressInput(
    {
      value,
      onChange,
      readOnly = false,
      label,
      expectedAddress,
      onMismatch,
      onMutationBlocked,
      id,
      name,
      className,
      placeholder,
      disabled,
      ...rest
    },
    ref,
  ) {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const lastAcceptedValueRef = useRef<string>(value ?? '');
    const [mismatchMessage, setMismatchMessage] = useState<string | null>(null);
    const generatedId = React.useId();
    const inputId = id ?? `wallet-address-${generatedId}`;

    // Keep the last accepted value in sync when the controlled value changes
    // from the outside (e.g. a freshly generated address).
    useEffect(() => {
      lastAcceptedValueRef.current = value ?? '';
    }, [value]);

    const reportMismatch = useCallback(
      (message: string) => {
        setMismatchMessage(message);
        onMismatch?.(message);
      },
      [onMismatch],
    );

    const clearMismatch = useCallback(() => {
      setMismatchMessage(null);
    }, []);

    const revertToLastAccepted = useCallback(
      (reason: string) => {
        const input = inputRef.current;
        const accepted = lastAcceptedValueRef.current;
        if (input && input.value !== accepted) {
          input.value = accepted;
        }
        onMutationBlocked?.(reason);
      },
      [onMutationBlocked],
    );

    const validate = useCallback((): boolean => {
      const current = normalizeAddress(inputRef.current?.value ?? value ?? '');

      if (!current) {
        reportMismatch('Wallet address is required.');
        return false;
      }

      if (!isValidAddressShape(current)) {
        reportMismatch('Wallet address format is invalid. Please verify the address.');
        return false;
      }

      if (expectedAddress && current.toLowerCase() !== normalizeAddress(expectedAddress).toLowerCase()) {
        reportMismatch(
          'Wallet address mismatch: the entered address does not match the generated address. Submission blocked.',
        );
        return false;
      }

      clearMismatch();
      return true;
    }, [value, expectedAddress, reportMismatch, clearMismatch]);

    useImperativeHandle(
      ref,
      () => ({
        validate,
        getMismatchMessage: () => mismatchMessage,
        clearMismatch,
        focus: () => inputRef.current?.focus(),
      }),
      [validate, mismatchMessage, clearMismatch],
    );

    const handleInput = useCallback(
      (event: React.FormEvent<HTMLInputElement>) => {
        const input = event.currentTarget;
        const nextValue = input.value;

        // Read-only / generated fields must never be mutated by autofill or
        // any other programmatic input event.
        if (readOnly) {
          revertToLastAccepted('Blocked mutation of read-only wallet address field.');
          return;
        }

        // Detect autofill-style mutations: an input event that fires without
        // the field being focused is typically a browser/password manager
        // autofill injection.
        if (document.activeElement !== input && nextValue !== lastAcceptedValueRef.current) {
          revertToLastAccepted('Blocked autofill mutation of wallet address field.');
          return;
        }

        lastAcceptedValueRef.current = nextValue;
        clearMismatch();
        onChange?.(nextValue);
      },
      [readOnly, revertToLastAccepted, clearMismatch, onChange],
    );

    const handleChange = useCallback(
      (event: React.ChangeEvent<HTMLInputElement>) => {
        const input = event.currentTarget;
        const nextValue = input.value;

        if (readOnly) {
          revertToLastAccepted('Blocked change of read-only wallet address field.');
          return;
        }

        if (document.activeElement !== input && nextValue !== lastAcceptedValueRef.current) {
          revertToLastAccepted('Blocked autofill change of wallet address field.');
          return;
        }

        lastAcceptedValueRef.current = nextValue;
        clearMismatch();
        onChange?.(nextValue);
      },
      [readOnly, revertToLastAccepted, clearMismatch, onChange],
    );

    const handlePaste = useCallback(
      (event: React.ClipboardEvent<HTMLInputElement>) => {
        if (readOnly) {
          event.preventDefault();
          revertToLastAccepted('Blocked paste into read-only wallet address field.');
          return;
        }

        const pasted = event.clipboardData?.getData('text') ?? '';
        const input = event.currentTarget;
        const selectionStart = input.selectionStart ?? input.value.length;
        const selectionEnd = input.selectionEnd ?? input.value.length;
        const nextValue =
          input.value.slice(0, selectionStart) + pasted + input.value.slice(selectionEnd);

        if (!isValidAddressShape(nextValue)) {
          event.preventDefault();
          reportMismatch(
            'Pasted value is not a valid wallet address. Paste blocked to prevent address substitution.',
          );
          return;
        }

        // Allow the paste to proceed; the resulting change event will be
        // validated again before submission.
      },
      [readOnly, revertToLastAccepted, reportMismatch],
    );

    const handleKeyDown = useCallback(
      (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (!readOnly) return;
        // Allow navigation and copy/select keys, block editing keys.
        const allowedKeys = [
          'Tab',
          'ArrowLeft',
          'ArrowRight',
          'ArrowUp',
          'ArrowDown',
          'Home',
          'End',
          'Shift',
          'Control',
          'Meta',
          'Alt',
        ];
        const isCopyShortcut =
          (event.ctrlKey || event.metaKey) && ['c', 'a'].includes(event.key.toLowerCase());
        if (!allowedKeys.includes(event.key) && !isCopyShortcut) {
          event.preventDefault();
        }
      },
      [readOnly],
    );

    const handleDrop = useCallback(
      (event: React.DragEvent<HTMLInputElement>) => {
        if (readOnly) {
          event.preventDefault();
          revertToLastAccepted('Blocked drop into read-only wallet address field.');
        }
      },
      [readOnly, revertToLastAccepted],
    );

    // Guard against autofill that bypasses React events by observing the DOM
    // value directly.
    useEffect(() => {
      const input = inputRef.current;
      if (!input) return;

      const observer = new MutationObserver(() => {
        if (readOnly && input.value !== lastAcceptedValueRef.current) {
          revertToLastAccepted('Blocked autofill mutation of read-only wallet address field.');
        }
      });

      observer.observe(input, { attributes: true, attributeFilter: ['value'] });

      return () => observer.disconnect();
    }, [readOnly, revertToLastAccepted]);

    const describedBy = mismatchMessage ? `${inputId}-error` : undefined;

    return (
      <div className="wallet-address-input">
        {label && (
          <label htmlFor={inputId} className="wallet-address-input__label">
            {label}
          </label>
        )}
        <input
          {...rest}
          ref={inputRef}
          id={inputId}
          name={name}
          type="text"
          className={className}
          placeholder={placeholder}
          disabled={disabled}
          readOnly={readOnly}
          value={value}
          onChange={handleChange}
          onInput={handleInput}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          onDrop={handleDrop}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          inputMode="text"
          data-lpignore="true"
          data-1p-ignore="true"
          data-form-type="other"
          data-bwignore="true"
          aria-readonly={readOnly || undefined}
          aria-invalid={mismatchMessage ? true : undefined}
          aria-describedby={describedBy}
        />
        {mismatchMessage && (
          <p
            id={`${inputId}-error`}
            role="alert"
            className="wallet-address-input__error"
            style={{ color: '#b00020', marginTop: '0.25rem' }}
          >
            {mismatchMessage}
          </p>
        )}
      </div>
    );
  },
);

export default WalletAddressInput;