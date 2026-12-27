// DWM Control Renderer De-Embed Module

(function attachDeEmbedModule() {
    if (typeof DWMControl === 'undefined') {
        console.error('DWMControl class must be loaded before deembed.js');
        return;
    }

    DWMControl.prototype.setupDeEmbed = function setupDeEmbed() {

        this.deembedData = {
            points: [],
            numPoints: 5,
            powerUnit: this.config.deembedPowerUnit || 'W',
            voltageInputMode: this.config.deembedVoltageMode || 'manual',
            powerRating: this.config.deembedPowerRating || null,
        };

        this.loadDeEmbedConfig();
        this.generateDataEntryFields();
        this.setupDeEmbedEvents();
        this.updateUploadButtonState();
    };

    DWMControl.prototype.loadDeEmbedConfig = function loadDeEmbedConfig() {
        const powerUnitsSelect = document.getElementById('power-units-select');
        const voltageInputMode = document.getElementById('voltage-input-mode');
        const powerRatingInput = document.getElementById('power-rating-input');

        if (powerUnitsSelect) {
            powerUnitsSelect.value = this.deembedData.powerUnit;
        }

        if (voltageInputMode) {
            voltageInputMode.value = this.deembedData.voltageInputMode;
        }

        if (powerRatingInput && this.deembedData.powerRating !== null) {
            powerRatingInput.value = this.deembedData.powerRating;
        }

        this.updatePowerUnitDisplay();
    };

    DWMControl.prototype.updatePowerUnitDisplay = function updatePowerUnitDisplay() {
        const powerUnitDisplay = document.getElementById('power-rating-unit');
        if (powerUnitDisplay) {
            powerUnitDisplay.textContent = this.deembedData.powerUnit;
        }
    };

    DWMControl.prototype.calculatePercentFS = function calculatePercentFS(index) {
        const point = this.deembedData.points[index];
        const fsDisplay = document.getElementById(`fs-${index}`);
        if (!point || !fsDisplay) {
            return;
        }

        if (point.power === null || this.deembedData.powerRating === null || this.deembedData.powerRating <= 0) {
            fsDisplay.textContent = '- %FS';
            fsDisplay.className = 'fs-display invalid';
            point.percentFS = null;
            return;
        }

        const powerInRatingUnits = this.convertPowerToUnits(point.power, this.deembedData.powerUnit, this.deembedData.powerUnit);
        const percentFS = (powerInRatingUnits / this.deembedData.powerRating) * 100;

        fsDisplay.textContent = `${percentFS.toFixed(2)} %FS`;
        fsDisplay.className = 'fs-display';
        point.percentFS = percentFS;
    };

    DWMControl.prototype.recalculateAllPercentFS = function recalculateAllPercentFS() {
        for (let i = 0; i < this.deembedData.points.length; i += 1) {
            this.calculatePercentFS(i);
        }
    };

    DWMControl.prototype.convertPowerToUnits = function convertPowerToUnits(power, fromUnit, toUnit) {
        let powerInWatts;
        switch (fromUnit) {
            case 'mW':
                powerInWatts = power / 1000;
                break;
            case 'W':
                powerInWatts = power;
                break;
            case 'kW':
                powerInWatts = power * 1000;
                break;
            case 'MW':
                powerInWatts = power * 1000000;
                break;
            default:
                powerInWatts = power;
                break;
        }

        switch (toUnit) {
            case 'mW':
                return powerInWatts * 1000;
            case 'W':
                return powerInWatts;
            case 'kW':
                return powerInWatts / 1000;
            case 'MW':
                return powerInWatts / 1000000;
            default:
                return powerInWatts;
        }
    };

    DWMControl.prototype.generateDataEntryFields = function generateDataEntryFields() {
        const container = document.getElementById('data-entry-container');
        const pointsSelect = document.getElementById('data-points-select');
        const voltageModeSelect = document.getElementById('voltage-input-mode');
        if (!container || !pointsSelect || !voltageModeSelect) {
            return;
        }

        const numPoints = Number.parseInt(pointsSelect.value, 10);
        const voltageMode = voltageModeSelect.value;

        container.innerHTML = '';
        this.deembedData.points = [];

        this.deembedData.points.push({ power: 0, voltage: 0, percentFS: 0 });

        for (let i = 0; i < numPoints; i += 1) {
            const row = document.createElement('div');
            row.className = 'data-entry-row';
            const pointIndex = i + 1;

            if (voltageMode === 'manual') {
                row.innerHTML = `
                    <label for="power-${pointIndex}">Point ${pointIndex}:</label>
                    <input type="number"
                           id="power-${pointIndex}"
                           class="power-input"
                           placeholder="Power level"
                           step="any"
                           min="0"
                           data-index="${pointIndex}">
                    <span class="fs-display invalid" id="fs-${pointIndex}">- %FS</span>
                    <input type="number"
                           id="voltage-input-${pointIndex}"
                           class="voltage-input"
                           placeholder="Voltage (mV)"
                           step="any"
                           min="0"
                           data-index="${pointIndex}"
                           aria-label="Point ${pointIndex} voltage in millivolts">
                    <span class="voltage-unit">mV</span>
                `;
            } else {
                row.innerHTML = `
                    <label for="power-${pointIndex}">Point ${pointIndex}:</label>
                    <input type="number"
                           id="power-${pointIndex}"
                           class="power-input"
                           placeholder="Power level"
                           step="any"
                           min="0"
                           data-index="${pointIndex}">
                    <span class="fs-display invalid" id="fs-${pointIndex}">- %FS</span>
                    <span class="voltage-display" id="voltage-${pointIndex}">- mV</span>
                    <button class="sample-btn" data-index="${pointIndex}" aria-label="Sample voltage for point ${pointIndex}">Sample</button>
                `;
            }

            container.appendChild(row);
            this.deembedData.points.push({ power: null, voltage: null, percentFS: null });
        }
    };

    DWMControl.prototype.setupDeEmbedEvents = function setupDeEmbedEvents() {

        const dataPointsSelect = document.getElementById('data-points-select');
        if (dataPointsSelect) {
            dataPointsSelect.addEventListener('change', (e) => {
                this.deembedData.numPoints = Number.parseInt(e.target.value, 10);
                this.generateDataEntryFields();
            });
        }

        const powerUnitsSelect = document.getElementById('power-units-select');
        if (powerUnitsSelect) {
            powerUnitsSelect.addEventListener('change', (e) => {
                this.deembedData.powerUnit = e.target.value;
                this.config.deembedPowerUnit = e.target.value;
                this.saveConfig();
                this.updatePowerUnitDisplay();
                this.recalculateAllPercentFS();
            });
        }

        const voltageInputMode = document.getElementById('voltage-input-mode');
        if (voltageInputMode) {
            voltageInputMode.addEventListener('change', (e) => {
                this.deembedData.voltageInputMode = e.target.value;
                this.config.deembedVoltageMode = e.target.value;
                this.saveConfig();
                this.generateDataEntryFields();
            });
        }

        const powerRatingInput = document.getElementById('power-rating-input');
        if (powerRatingInput) {
            powerRatingInput.addEventListener('input', (e) => {
                let value = Number.parseFloat(e.target.value);
                if (value <= 0) {
                    if (value < 0) {
                        e.target.value = '';
                        e.target.style.borderColor = 'var(--color-warning)';
                        setTimeout(() => {
                            e.target.style.borderColor = '';
                        }, 1000);
                    }
                    value = null;
                }

                this.deembedData.powerRating = Number.isNaN(value) ? null : value;
                this.config.deembedPowerRating = this.deembedData.powerRating;
                this.saveConfig();
                this.recalculateAllPercentFS();
            });
        }

        document.addEventListener('input', (e) => {
            if (e.target.classList.contains('power-input')) {
                const index = Number.parseInt(e.target.dataset.index, 10);
                let value = Number.parseFloat(e.target.value);

                if (value < 0) {
                    value = 0;
                    e.target.value = 0;
                    e.target.style.borderColor = 'var(--color-warning)';
                    setTimeout(() => {
                        e.target.style.borderColor = '';
                    }, 1000);
                }

                this.deembedData.points[index].power = Number.isNaN(value) ? null : value;
                this.calculatePercentFS(index);
            }
        });

        document.addEventListener('change', (e) => {
            if (e.target.classList.contains('voltage-input')) {
                const index = Number.parseInt(e.target.dataset.index, 10);
                let value = Number.parseFloat(e.target.value);

                if (value < 0) {
                    value = 0;
                    e.target.value = 0;
                    e.target.style.borderColor = 'var(--color-warning)';
                    setTimeout(() => {
                        e.target.style.borderColor = '';
                    }, 1000);
                }

                this.deembedData.points[index].voltage = Number.isNaN(value) ? null : value;
            }
        });

        document.addEventListener('click', (e) => {
            if (e.target.classList.contains('sample-btn')) {
                const index = Number.parseInt(e.target.dataset.index, 10);
                this.sampleVoltage(index);
            }
        });

        const computeBtn = document.getElementById('compute-btn');
        if (computeBtn) {
            computeBtn.addEventListener('click', () => {
                this.computePolynomialFit();
            });
        } else {
            console.error('Compute button not found in DOM');
        }

        const uploadBtn = document.getElementById('upload-coefficients-btn');
        if (uploadBtn) {
            uploadBtn.addEventListener('click', () => {
                this.uploadCoefficients();
            });
        }
    };

    // The detector voltage of the active meter, in millivolts: the `pvolt` field of a
    // power snapshot (field 7 of `d`, see the USB API reference).
    DWMControl.prototype.readDetectorVoltage = async function readDetectorVoltage() {
        const key = this.activeMeterKey;
        const record = key ? this.meterRegistry.get(key) : null;
        if (!record || record.connectionState !== 'connected') {
            throw new Error('Connect a meter first');
        }
        const snapshot = await this.sendApiCommand(key, 'pwr.snap', {}, { timeoutMs: 2000 });
        const millivolts = Number.parseFloat(String(snapshot.d || '').split(',')[6]);
        if (!Number.isFinite(millivolts)) {
            throw new Error('The meter did not report a detector voltage');
        }
        return millivolts;
    };

    DWMControl.prototype.sampleVoltage = async function sampleVoltage(index) {
        const btn = document.querySelector(`[data-index="${index}"].sample-btn`);
        const voltageDisplay = document.getElementById(`voltage-${index}`);
        if (!btn || !voltageDisplay) {
            return;
        }

        try {
            btn.disabled = true;
            btn.textContent = 'Sampling...';

            const millivolts = await this.readDetectorVoltage();
            const voltage = millivolts.toFixed(2);
            this.deembedData.points[index].voltage = Number.parseFloat(voltage);
            voltageDisplay.textContent = `${voltage} mV`;
            voltageDisplay.classList.add('has-value');
            this.appendOutput(`Sampled voltage for point ${index + 1}: ${voltage} mV`);
        } catch (error) {
            this.appendOutput(`Error sampling voltage: ${error.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = 'Sample';
        }
    };

    DWMControl.prototype.computePolynomialFit = async function computePolynomialFit() {
        try {
            this.appendOutput('Starting polynomial fit computation...');

            const additionalValidPoints = this.deembedData.points.slice(1).filter((point) => (
                point.percentFS !== null && point.voltage !== null && !Number.isNaN(point.percentFS)
            ));

            if (additionalValidPoints.length < 2) {
                this.appendOutput('Error: Need at least 2 complete data points (beyond origin) with valid %FS values for polynomial fit', 'error');
                this.announce('De-embed fit needs at least 2 complete data points beyond the origin', { assertive: true });
                return;
            }

            if (this.deembedData.powerRating === null || this.deembedData.powerRating <= 0) {
                this.appendOutput('Error: Please enter a valid power rating (full scale) before computing', 'error');
                this.announce('De-embed fit needs a valid full-scale power rating', { assertive: true });
                return;
            }

            const allValidPoints = [this.deembedData.points[0], ...additionalValidPoints];
            const percentFSData = allValidPoints.map((point) => point.percentFS);
            const voltageData = allValidPoints.map((point) => point.voltage);

            this.appendOutput(`Starting polynomial regression with ${allValidPoints.length} data points (including origin)...`);

            const result = await window.electronAPI.polynomialRegression({
                xData: voltageData,
                yData: percentFSData,
                degree: 3,
            });

            if (!result.success) {
                throw new Error(result.error);
            }

            this.displayResults(result.coefficients, result.rSquared);
            this._a11yOnFitResult(result.rSquared);

            const scaledCoefficients = [
                (result.coefficients[0] * 1000) / 100,
                (result.coefficients[1] * 1000000) / 100,
                (result.coefficients[2] * 1000000) / 100,
            ];

            this.appendOutput('Polynomial fit completed successfully!');
            this.appendOutput(`- Data points used: ${result.dataPoints}`);
            this.appendOutput(`- Quality of Measurement: ${(result.rSquared * 100).toFixed(3)}%`);

            if (result.rSquared < 0.995) {
                this.appendOutput(` WARNING: Low quality of measurement (${(result.rSquared * 100).toFixed(3)}%) indicates poor fit quality!`, 'error');
                this.appendOutput('Consider adding more data points or checking measurement accuracy.', 'error');
            }

            this.appendOutput('De-embedding coefficients (scaled for meter upload):');
            this.appendOutput(`- COEF 1 (Linear × 10): ${scaledCoefficients[0].toFixed(3)}`);
            this.appendOutput(`- COEF 2 (Quadratic × 1E4): ${scaledCoefficients[1].toFixed(3)}`);
            this.appendOutput(`- COEF 3 (Cubic × 1E4): ${scaledCoefficients[2].toFixed(3)}`);
        } catch (error) {
            console.error('Polynomial fit error:', error);
            this.appendOutput(`Error computing polynomial fit: ${error.message}`, 'error');
            this.announce(`De-embed fit failed: ${error.message}`, { assertive: true });
        }
    };

    DWMControl.prototype.displayResults = function displayResults(coefficients, rSquared) {
        const resultsSection = document.getElementById('results-section');
        if (resultsSection) {
            resultsSection.style.display = 'block';
        }

        this.originalCoefficients = coefficients;

        const scaledCoefficients = [
            (coefficients[0] * 1000) / 100,
            (coefficients[1] * 1000000) / 100,
            (coefficients[2] * 1000000) / 100,
        ];

        this.currentCoefficients = scaledCoefficients;

        const coef1 = document.getElementById('coef1-value');
        const coef2 = document.getElementById('coef2-value');
        const coef3 = document.getElementById('coef3-value');
        const rSquaredElement = document.getElementById('r-squared-value');

        if (coef1) {
            coef1.textContent = scaledCoefficients[0].toFixed(3);
        }
        if (coef2) {
            coef2.textContent = scaledCoefficients[1].toFixed(3);
        }
        if (coef3) {
            coef3.textContent = scaledCoefficients[2].toFixed(3);
        }

        if (rSquaredElement) {
            const rSquaredPercent = rSquared * 100;
            rSquaredElement.textContent = `${rSquaredPercent.toFixed(3)}%`;
            if (rSquared < 0.995) {
                rSquaredElement.classList.add('low-rsquared');
            } else {
                rSquaredElement.classList.remove('low-rsquared');
            }
        }

        this.updateUploadButtonState();
    };

    DWMControl.prototype.updateUploadButtonState = function updateUploadButtonState() {
        const uploadBtn = document.getElementById('upload-coefficients-btn');
        if (!uploadBtn) {
            return;
        }

        if (!this.isConnected) {
            uploadBtn.disabled = true;
            uploadBtn.innerHTML = '<span class="btn-icon"></span> Device Not Connected';
            uploadBtn.title = 'Connect to a device to upload coefficients';
            return;
        }

        uploadBtn.disabled = false;
        uploadBtn.innerHTML = '<span class="btn-icon"></span> Upload Coefficients';
        uploadBtn.title = 'Upload coefficients to the connected device';
    };

    // The meter firmware has no USB command for writing coefficients (see the USB API
    // reference), so nothing can be sent yet. Its controls are hidden (.upload-section in
    // styles-control.css); this says so plainly if it is ever reached.
    DWMControl.prototype.uploadCoefficients = async function uploadCoefficients() {
        const message = 'Coefficients cannot be uploaded: the meter firmware has no command for it yet. Nothing was sent.';
        this.appendOutput(message, 'error');
        if (typeof this.announce === 'function') this.announce(message, { assertive: true });
    };
})();
