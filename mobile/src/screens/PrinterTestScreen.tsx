import React from 'react'
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native'
import { ScreenChrome } from '../components/ScreenChrome'
import { styles } from '../styles/appStyles'
import { encodeEscPos, previewText, testReceiptLines } from '../printing/escpos'
import {
  FoundPrinter,
  PrinterLink,
  connectPrinter,
  disconnectPrinter,
  ensurePermissions,
  scanForPrinters,
  sendBytes,
  waitUntilPoweredOn,
} from '../printing/blePrinter'

type Phase = 'idle' | 'scanning' | 'connecting' | 'connected' | 'printing'

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Stand-alone check that this phone can print on the thermal receipt printer.
 * It sends a sample receipt only: no payment is recorded and nothing is saved.
 */
export function PrinterTestScreen({ onClose }: { onClose?: () => void } = {}) {
  const [phase, setPhase] = React.useState<Phase>('idle')
  const [found, setFound] = React.useState<FoundPrinter[]>([])
  const [link, setLink] = React.useState<PrinterLink | null>(null)
  const [printerName, setPrinterName] = React.useState('')
  const [party, setParty] = React.useState('Apartament 12, Ionescu Ștefan')
  const [amount, setAmount] = React.useState('359,37')
  const [log, setLog] = React.useState<string[]>([])
  const stopScanRef = React.useRef<(() => void) | null>(null)
  const linkRef = React.useRef<PrinterLink | null>(null)

  const note = React.useCallback((message: string) => {
    const time = new Date().toTimeString().slice(0, 8)
    setLog((prev) => [`${time}  ${message}`, ...prev].slice(0, 40))
  }, [])

  React.useEffect(() => {
    return () => {
      stopScanRef.current?.()
      disconnectPrinter(linkRef.current)
    }
  }, [])

  const lines = React.useMemo(
    () => testReceiptLines({ party, amount, qr: 'https://vicusia.ro/test' }),
    [party, amount],
  )

  const scan = async () => {
    setFound([])
    try {
      if (!(await ensurePermissions())) {
        note('Bluetooth permission was refused.')
        return
      }
      await waitUntilPoweredOn()
    } catch (err) {
      note(`Bluetooth is not available: ${errorText(err)}`)
      return
    }
    setPhase('scanning')
    note('Scanning for 8 seconds…')
    const durationMs = 8000
    stopScanRef.current = scanForPrinters(
      (printer) =>
        setFound((prev) =>
          prev.some((p) => p.id === printer.id) ? prev : [...prev, printer].sort((a, b) => Number(b.likely) - Number(a.likely)),
        ),
      (err) => {
        note(`Scan failed: ${err.message}`)
        setPhase('idle')
      },
      durationMs,
    )
    setTimeout(() => setPhase((p) => (p === 'scanning' ? 'idle' : p)), durationMs)
  }

  const connect = async (printer: FoundPrinter) => {
    stopScanRef.current?.()
    setPhase('connecting')
    note(`Connecting to ${printer.name}…`)
    try {
      const next = await connectPrinter(printer.id)
      linkRef.current = next
      setLink(next)
      setPrinterName(printer.name)
      setPhase('connected')
      note(`Connected on ${next.characteristic.slice(0, 8)}, ${next.chunk} bytes per packet.`)
      next.device.onDisconnected(() => {
        linkRef.current = null
        setLink(null)
        setPhase('idle')
        note('Printer disconnected.')
      })
    } catch (err) {
      note(`Could not connect: ${errorText(err)}`)
      setPhase('idle')
    }
  }

  const print = async () => {
    if (!link) return
    const data = encodeEscPos(lines)
    setPhase('printing')
    const started = Date.now()
    try {
      await sendBytes(link, data)
      note(`Sent ${data.length} bytes in ${Date.now() - started} ms.`)
    } catch (err) {
      note(`Print failed: ${errorText(err)}`)
    } finally {
      setPhase(linkRef.current ? 'connected' : 'idle')
    }
  }

  const disconnect = async () => {
    await disconnectPrinter(link)
  }

  const busy = phase === 'scanning' || phase === 'connecting' || phase === 'printing'
  const status =
    phase === 'connected' || phase === 'printing'
      ? `Connected: ${printerName}`
      : phase === 'connecting'
        ? 'Connecting…'
        : phase === 'scanning'
          ? 'Scanning…'
          : 'Not connected'

  const body = (
      <ScrollView contentContainerStyle={styles.dashboardStack} keyboardShouldPersistTaps="handled">
        <View style={styles.dashboardCard}>
          <Text style={styles.cardTitle}>1. Printer</Text>
          <View style={local.statusRow}>
            {busy ? <ActivityIndicator size="small" /> : null}
            <Text style={[styles.cardSubtle, link ? styles.balanceGood : null]}>{status}</Text>
          </View>
          {link ? (
            <TouchableOpacity style={[styles.button, styles.buttonGhost, local.gap]} onPress={disconnect} disabled={phase === 'printing'}>
              <Text style={styles.buttonGhostText}>Disconnect</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity style={[styles.button, local.gap, busy && styles.buttonDisabled]} onPress={scan} disabled={busy}>
              <Text style={styles.buttonText}>Search for printers</Text>
            </TouchableOpacity>
          )}
          {!link && found.length === 0 && phase === 'idle' ? (
            <Text style={[styles.mutedSmall, local.gap]}>Switch the printer on and keep it near the phone.</Text>
          ) : null}
          {!link
            ? found.map((printer) => (
                <TouchableOpacity key={printer.id} style={styles.row} onPress={() => connect(printer)} disabled={phase === 'connecting'}>
                  <Text style={styles.rowLabel}>
                    {printer.name}
                    {printer.likely ? '  · printer' : ''}
                  </Text>
                  <Text style={styles.rowAmount}>Connect</Text>
                </TouchableOpacity>
              ))
            : null}
        </View>

        <View style={styles.dashboardCard}>
          <Text style={styles.cardTitle}>2. Sample receipt</Text>
          <Text style={[styles.mutedSmall, local.gap]}>Received from</Text>
          <TextInput style={styles.input} value={party} onChangeText={setParty} />
          <Text style={[styles.mutedSmall, local.gap]}>Amount (RON)</Text>
          <TextInput style={styles.input} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
          <View style={local.paper}>
            <Text style={local.paperText}>{previewText(lines)}</Text>
          </View>
          <TouchableOpacity
            style={[styles.button, local.gap, (!link || phase === 'printing') && styles.buttonDisabled]}
            onPress={print}
            disabled={!link || phase === 'printing'}
          >
            <Text style={styles.buttonText}>{phase === 'printing' ? 'Printing…' : 'Print test receipt'}</Text>
          </TouchableOpacity>
          <Text style={[styles.mutedSmall, local.gap]}>This only prints a sample. No payment is recorded.</Text>
        </View>

        <View style={styles.dashboardCard}>
          <Text style={styles.cardTitle}>Log</Text>
          {log.length === 0 ? <Text style={styles.mutedSmall}>Nothing yet.</Text> : null}
          {log.map((entry, index) => (
            <Text key={`${index}-${entry}`} style={local.logText}>
              {entry}
            </Text>
          ))}
        </View>
      </ScrollView>
  )

  // Opened from the sign-in screen (development builds): no session, so no app chrome.
  if (onClose) {
    return (
      <View style={styles.screen}>
        <View style={styles.headerRow}>
          <Text style={styles.title}>Printer test</Text>
          <TouchableOpacity style={styles.buttonSecondarySmall} onPress={onClose}>
            <Text style={styles.buttonSecondaryText}>Back to sign in</Text>
          </TouchableOpacity>
        </View>
        {body}
      </View>
    )
  }
  return <ScreenChrome title="Printer test">{body}</ScreenChrome>
}

const mono = Platform.select({ ios: 'Menlo', default: 'monospace' })

const local = StyleSheet.create({
  gap: { marginTop: 10 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  paper: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#e2e2ea', borderRadius: 8, padding: 10, marginTop: 12 },
  paperText: { fontFamily: mono, fontSize: 10, color: '#111' },
  logText: { fontFamily: mono, fontSize: 11, color: '#444', marginTop: 4 },
})
