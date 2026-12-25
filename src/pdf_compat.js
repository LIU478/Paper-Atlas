// 为较低版本的 Chromium（如 Electron 40 / Chrome 144）补齐 pdf.js 5.7 依赖的新 ECMAScript API。
// 该模块无 DOM 依赖，可同时被主线程和 PDF Worker 引入。

if (typeof Map.prototype.getOrInsertComputed !== 'function') {
  Object.defineProperty(Map.prototype, 'getOrInsertComputed', {
    value: function getOrInsertComputed(key, callbackfn) {
      if (typeof callbackfn !== 'function') throw new TypeError('callbackfn is not a function');
      if (this.has(key)) return this.get(key);
      const value = callbackfn(key);
      this.set(key, value);
      return value;
    },
    writable: true,
    configurable: true,
  });
}

if (typeof Map.prototype.getOrInsert !== 'function') {
  Object.defineProperty(Map.prototype, 'getOrInsert', {
    value: function getOrInsert(key, value) {
      if (this.has(key)) return this.get(key);
      this.set(key, value);
      return value;
    },
    writable: true,
    configurable: true,
  });
}

if (typeof WeakMap.prototype.getOrInsertComputed !== 'function') {
  Object.defineProperty(WeakMap.prototype, 'getOrInsertComputed', {
    value: function getOrInsertComputed(key, callbackfn) {
      if (typeof callbackfn !== 'function') throw new TypeError('callbackfn is not a function');
      if (this.has(key)) return this.get(key);
      const value = callbackfn(key);
      this.set(key, value);
      return value;
    },
    writable: true,
    configurable: true,
  });
}

if (typeof WeakMap.prototype.getOrInsert !== 'function') {
  Object.defineProperty(WeakMap.prototype, 'getOrInsert', {
    value: function getOrInsert(key, value) {
      if (this.has(key)) return this.get(key);
      this.set(key, value);
      return value;
    },
    writable: true,
    configurable: true,
  });
}

if (typeof Math.sumPrecise !== 'function') {
  Object.defineProperty(Math, 'sumPrecise', {
    value: function sumPrecise(items) {
      if (items == null || typeof items[Symbol.iterator] !== 'function') {
        throw new TypeError('Math.sumPrecise requires an iterable');
      }
      let sum = 0;
      let compensation = 0;
      for (const item of items) {
        if (typeof item !== 'number') throw new TypeError('Math.sumPrecise expects numbers');
        if (Number.isNaN(item)) return NaN;
        if (!Number.isFinite(item)) return item;
        // Kahan 补偿求和，满足 pdf.js 对版面宽度/长度累加精度的需求
        const y = item - compensation;
        const t = sum + y;
        compensation = (t - sum) - y;
        sum = t;
      }
      return sum;
    },
    writable: true,
    configurable: true,
  });
}
