// De-Embed calculations shared by the desktop app and the network server.
// Pure (no Electron). The fitting maths lives in lib/regression.js.

const { calculateZeroOffsetPolynomial } = require('../regression');

const MAX_POINTS = 5000;
const MAX_DEGREE = 6;

function polynomialRegression({ xData, yData, degree = 3 } = {}) {
  try {
    if (!Array.isArray(xData) || !Array.isArray(yData)) {
      throw new Error('Input data must be arrays');
    }

    if (xData.length !== yData.length) {
      throw new Error('X and Y data arrays must have the same length');
    }

    if (!Number.isInteger(degree) || degree < 1 || degree > MAX_DEGREE) {
      throw new Error(`Polynomial degree must be a whole number from 1 to ${MAX_DEGREE}`);
    }

    if (xData.length > MAX_POINTS) {
      throw new Error(`Too many data points (maximum ${MAX_POINTS})`);
    }

    if (xData.length < degree + 1) {
      throw new Error(`Need at least ${degree + 1} data points for degree ${degree} polynomial`);
    }

    const toNumber = (v) => (typeof v === 'number' || typeof v === 'string' ? Number.parseFloat(v) : NaN);
    xData = xData.map(toNumber);
    yData = yData.map(toNumber);
    if (![...xData, ...yData].every(Number.isFinite)) {
      throw new Error('Input data must be numbers');
    }

    const coefficients = calculateZeroOffsetPolynomial(xData, yData, degree);

    // Calculate R-squared
    const meanY = yData.reduce((sum, y) => sum + y, 0) / yData.length;
    const predictedY = xData.map((x) => {
      let result = 0;
      for (let j = 0; j < coefficients.length; j++) {
        result += coefficients[j] * Math.pow(x, j + 1);
      }
      return result;
    });

    const ssRes = yData.reduce((sum, y, i) => sum + Math.pow(y - predictedY[i], 2), 0);
    const ssTot = yData.reduce((sum, y) => sum + Math.pow(y - meanY, 2), 0);
    const rSquared = 1 - (ssRes / ssTot);

    // Create equation string
    let equation = 'y = ';
    for (let i = coefficients.length - 1; i >= 0; i--) {
      const coeff = coefficients[i];
      const power = i + 1;

      if (i === coefficients.length - 1) {
        equation += `${coeff.toFixed(6)}`;
      } else {
        equation += coeff >= 0 ? ` + ${coeff.toFixed(6)}` : ` - ${Math.abs(coeff).toFixed(6)}`;
      }

      if (power > 1) {
        equation += `x^${power}`;
      } else {
        equation += 'x';
      }
    }

    return {
      success: true,
      coefficients,
      rSquared,
      equation,
      dataPoints: xData.length,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// De-embed voltage sampling.
// In a real implementation this would read the power meter; for now it simulates a
// realistic reading (100 to 2000 mV) after a short delay, exactly as before.
async function sampleVoltage() {
  try {
    await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 200));
    const voltage = Math.random() * 1900 + 100;
    return { success: true, voltage, timestamp: new Date().toISOString() };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

module.exports = { polynomialRegression, sampleVoltage, MAX_POINTS, MAX_DEGREE };
