## ETC Paradigm Architectural Control

A module for controlling ETC-Paradigm Architectural Control Systems.

**Connection**
This module needs to be run from a computer on the same network as the Paradigm system.

**Available Commands**

* Set Channel Level
* Adjust Channel Level - Helpful for Rotary Actions
* Run Macro
* Activate/Deactivate Preset
* Record Preset
* Open, Close, Toggle Walls
* Start, Stop, Pause, Resume Sequences
* Activate/Deactivate Overrides

**Available Feedbacks**

**Supported versions**

The module detects the firmware by itself.

* **Firmware 3 and earlier**: everything listed above, using the JSON interface of the processor.
* **Firmware 4 and later**: presets, macros and overrides, using the Control page of the processor's web interface. Nothing has to be configured in LightDesigner. Developed with a P-ACP running 6.0.1.

**Firmware 4 and later**

* The Control page must open in a browser at `http://<processor IP>/?_=/control` without logging in.
* Objects are identified by name, for example `$(paradigm:preset_house_full_state)`. After renaming an object in LightDesigner, select it again in your buttons.
* After adding objects in LightDesigner, disable and enable the connection to see them.
* The web interface only offers the opposite of the current state for macros and overrides. Turning on a macro that is already on does nothing.
* If the processor asks for confirmation, for example when recording, the action is not done and an error is logged.
* Channel levels are not available. Sequences and walls are included, but have not been tried on a real system.
* Only spaces at the top level of the tree on the Control page are read.

**Output Groups (firmware 4 and later)**

Shows if the Paradigm is sending levels to a set of addresses, for example the house lights or the stage lights, whichever preset or station caused it. Enter the groups in the settings of the connection:

`House: 101/1-60, 101/70; Stage: 2/1-388, 3/389-480`

Each part is `universe/address` or `universe/first-last`. The Universe View of the processor's web interface shows which channel and space an address belongs to when you click on it. Every group has a variable with its highest level in percent, for example `$(paradigm:output_house_level)`, and can be used in the feedback "Output Group State". Addresses that are controlled by another source, such as a console, are not counted. The level is `?` when it can not be read.

This module does not use the UDP serial interface (PSAP).
