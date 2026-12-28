# ESP32 ScopeGen

A 3-channel oscilloscope and 2-channel function generator on one ESP32. It has a
browser GUI that the board serves over Wi-Fi, so there is nothing to install.

| Scope input | Pin | Generator output | Pin |
|---|---|---|---|
| CH1 | GPIO36 (VP) | CH1 (DAC1) | GPIO25 |
| CH2 | GPIO39 (VN) | CH2 (DAC2) | GPIO26 |
| CH3 | GPIO34 | Pulse (LEDC) | GPIO27 |

For a quick self-test, jumper **GPIO25 → GPIO36** and **GPIO27 → GPIO34**.

## Features

**Oscilloscope**
- 3 channels on ADC1 continuous (DMA) mode, up to 600 kS/s aggregate
  (200 kS/s per channel with 3 enabled, 600 kS/s with 1)
- Time base from 10 µs/div to 10 s/div. Slow time bases are decimated with
  averaging, and at 100 ms/div and slower the display switches to roll mode
- Edge trigger with hysteresis: source, rising/falling slope, level, adjustable
  pre-trigger position, Auto/Normal/Single modes, and sub-sample interpolation
  to cut jitter
- Per channel: V/div, position, DC/AC coupling, invert, probe factor (×1 to ×100, or your own R1/R2 divider)
- Measurements: frequency, period, Vpp, max, min, mean, RMS, duty
- Time and voltage cursors, math channel (A+B, A−B, A×B), FFT (Hann, flat-top,
  or rectangular window, with peak readout), XY mode, persistence, averaging,
  autoset
- Export the screen as PNG or the samples as CSV
- Drag the on-screen markers to set position, trigger level, trigger point,
  and cursors

**Function generator**
- CH1/CH2: 8-bit DDS at 100 kS/s with 32-bit phase accumulators
  (frequency resolution about 23 µHz)
- Waveforms: sine, square (duty), triangle (symmetry), ramp, noise, DC, and
  arbitrary. Draw an arbitrary waveform with the mouse or start from a preset
- Amplitude, offset, phase, and phase alignment across the two channels
- Linear or logarithmic frequency sweep
- Pulse output: hardware PWM from 1 Hz to 10 MHz with duty control (LEDC)

## Build & flash

Needs ESP-IDF v5.1 or newer. It was built and tested against v5.1.7. The mDNS
component is fetched automatically on the first build.

```bash
. ~/esp/esp-idf/export.sh
idf.py set-target esp32
idf.py menuconfig          # optional: ScopeGen → Wi-Fi settings
idf.py -p /dev/ttyUSB0 flash monitor
```

## Connect

- By default the board starts an access point named **ScopeGen** (password `scopegen`).
  Join it and open **http://192.168.4.1/**.
- To use your own network, set *ScopeGen → Join existing Wi-Fi* in menuconfig.
  The IP address is printed on the serial monitor, or open **http://scopegen.local/**.

**Demo mode:** open `web/index.html` straight from disk, or add `?demo` to the URL.
The GUI then runs against a simulated device, with the generator outputs looped
back to the scope inputs. Use this to work on the UI without hardware.

## Use it as an oscilloscope

1. Connect the **ground** of your circuit to a GND pin on the ESP32.
2. Connect the signal to **GPIO36** (CH1). It must stay between 0 and 3.3 V. For
   anything larger or negative, see [Signals above 3.3 V](#signals-above-33-v).
3. Open the GUI, turn on CH1 and turn off the channels you don't need. Fewer
   channels means a faster sample rate for the rest.
4. Press **Autoset**. If the signal is slower than about 150 Hz, set **Time / div**
   by hand so that two or three periods fit on the screen.
5. Fine-tune the picture:

| To do this | Use |
|---|---|
| Stretch or squeeze the wave in time | **Time / div**, the mouse wheel, or ← → |
| Change its height | **V/div** on the channel card, or Shift + wheel |
| Move it up or down | Drag the channel marker on the left edge |
| Stop it from drifting sideways | Set the trigger **Source** to your channel, then press **50%** |
| Remove a DC offset | Set the channel to **AC** |
| Catch a one-off event | Set the trigger level, then press **Single** |
| Freeze the screen | **Stop**, or Space |

Frequency, peak-to-peak, mean, RMS and duty cycle appear below the screen.
Cursors, math, FFT, XY mode and averaging are in the **Analysis** panel. **PNG** and
**CSV** save the screen or the samples.

An unconnected input often shows a rough 50/60 Hz square wave. That is mains hum
picked up by the loose wire, not a fault.

## Use it as a function generator

1. Connect GND to the ground of your circuit, and take the signal from **GPIO25**
   (CH1) or **GPIO26** (CH2). A 1 kΩ series resistor protects the pin.
2. In the **Function generator** section, turn the channel on. CH1 is already on at
   power-up, with a 1 kHz sine.
3. Pick a waveform and set the values. You can type `2.5k`, or use the arrow keys
   and the mouse wheel.

| Setting | Meaning |
|---|---|
| Frequency | 0.01 Hz to 50 kHz. Sines look clean up to about 10 kHz |
| Amplitude | Peak-to-peak voltage |
| Offset | Voltage at the centre of the wave. Use 1.65 V for the most headroom |
| Duty / Symmetry | On-time of a square wave, or the slope balance of a triangle |
| Phase | Shift relative to the other channel. Press **Align phase** to line both up |
| Sweep | Moves from *Frequency* to *Stop frequency* over the sweep time |
| Ext. amp | Shows the amplitude at the output of your own amplifier. See [Signals above 3.3 V](#signals-above-33-v) |

The output can't leave the 0 to 3.3 V range, so keep offset ± half the amplitude
inside it. The GUI warns you when the wave is clipped. For example, 2 Vpp at 1.65 V
offset swings from 0.65 to 2.65 V.

For an **arbitrary** wave, choose the last waveform button and draw on the pad.

For a fast digital clock, use the **Pulse** output on **GPIO27**: 1 Hz to 10 MHz,
3.3 V logic.

## Use both together

**One board** can generate and measure at the same time. Connect GPIO25 to GPIO36
and press Autoset.

**Two boards:** connect GND to GND, then GPIO25 of the generator through 1 kΩ to
GPIO36 of the scope. Power each board from its own USB port and don't join their
3V3 or 5V pins. Before flashing each board, give it its own access-point SSID and
hostname in `idf.py menuconfig` → *ScopeGen*. Otherwise both create the same
network, and you can't tell which one you are controlling.

## Signals above 3.3 V

You need an external circuit for this, both to measure and to generate. The settings
below only make the GUI show the real voltages. **They don't protect the pins.**

**Measuring, with a resistor divider.** R1 goes from your signal to the pin, and R2
from the pin to GND. On the channel card, change ×1 to **R1/R2** and enter both values:

    input voltage = (pin voltage − zero) × (1 + R1/R2)

- *Zero at* is the pin voltage when the input is at 0 V. Leave it at 0 for a plain
  divider. If yours is biased to accept negative voltages, connect its input to GND
  and press **Set zero**.
- The line below the fields shows the range you can measure. For example, 18 kΩ and
  2 kΩ give ×10, or 0 to 31 V.

**Generating, with a non-inverting op-amp.** R1 goes from the inverting input to
ground, and R2 from the output to the inverting input. On the generator card, turn on
**Ext. amp** and enter both values. **Amp output** is then the voltage after the
amplifier, and the line below shows what the pin makes:

    amplifier output = pin voltage × (1 + R2/R1)

The amplifier's supply still limits the output, and the GUI can't know that limit.
These settings are saved in your browser, not on the board.

These reference designs add a protected ÷10 input (about ±14 V) and an output
amplifier for up to 24 Vpp from a 30 V supply:

- [741 op-amp version](docs/amplifier-opamp-741.png)
- [NPN transistor version](docs/amplifier-npn.png)

| Circuit | Scope setting | Generator setting |
|---|---|---|
| 741 | R1 18k, R2 2k, zero 1.485 V | R1 10k, R2 82k |
| NPN | R1 18k, R2 2k, zero 1.485 V | R1 1k, R2 9k (a stand-in for its gain of about 10) |

R2 is 2k here because the two 4 kΩ resistors at the pin act together as 2 kΩ.

Both have been simulated but not yet built, so follow the checks on each diagram
before connecting the ESP32. Never connect any of this to mains voltage.

## Layout

| Path | Purpose |
|---|---|
| `main/scope.c` | ADC DMA capture, calibration LUT, decimation, trigger state machine, frame building |
| `main/siggen.c` | DDS timer ISR (core 1), waveform tables, sweep, LEDC pulse |
| `main/web.c` | HTTP server, WebSocket protocol (documented at the top of the file) |
| `main/wifi.c` | AP / AP+STA and mDNS |
| `docs/` | Reference circuits for signals above 3.3 V |
| `web/` | GUI (`index.html`, `style.css`, `app.js`), embedded into the firmware at build time |

## Limits worth knowing

- **Input range is about 0.1 to 3.1 V.** The ESP32 ADC is non-linear near both ends.
  For larger signals, use a resistor divider and enter its values as R1/R2.
  Never drive an input below 0 V or above 3.3 V.
- **Bandwidth:** for a usable picture, keep signals below about 1/10 of the
  per-channel sample rate. Fewer enabled channels means a faster rate per
  channel.
- **DAC outputs** are 8-bit, 0 to 3.3 V, and fairly high impedance. Buffer them
  with an op-amp before driving a load. A small RC low-pass filter
  (for example 1 kΩ + 10 nF) smooths the DDS steps. Above about 10 kHz there are
  fewer than 10 samples per period, and the GUI warns you.
- Both DACs and the ADC sample clock derive from the ESP32's clocks, so
  generator-to-scope timing is coherent but not lab-accurate.

## Test it and fix bugs

Please test it out, on your own ESP32 or in demo mode with no hardware. If you find a
bug, please fix it and open a
[pull request](https://github.com/SarvaarthN/esp32-scopegen/pulls).

Can't fix it yourself? Open an
[issue](https://github.com/SarvaarthN/esp32-scopegen/issues) and include:

- your ESP32 board and ESP-IDF version
- what you did, what you expected and what happened instead
- a screenshot, if it's something on the screen (the **PNG** button saves the trace)

## License

[MIT](LICENSE)
