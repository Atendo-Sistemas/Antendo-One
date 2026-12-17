// Validação de dígito verificador de CPF/CNPJ para entradas novas/edições.
// Registros antigos já salvos não são revalidados na leitura.

const digitsOnly = (value: unknown) => String(value ?? '').replace(/\D/g, '');

export function isValidCpf(value: unknown): boolean {
  const cpf = digitsOnly(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const check = (length: number) => {
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += Number(cpf[i]) * (length + 1 - i);
    const digit = (sum * 10) % 11;
    return (digit === 10 ? 0 : digit) === Number(cpf[length]);
  };
  return check(9) && check(10);
}

export function isValidCnpj(value: unknown): boolean {
  const cnpj = digitsOnly(value);
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;
  const check = (length: number) => {
    let sum = 0;
    let weight = length - 7;
    for (let i = 0; i < length; i += 1) {
      sum += Number(cnpj[i]) * weight;
      weight = weight === 2 ? 9 : weight - 1;
    }
    const digit = sum % 11;
    return (digit < 2 ? 0 : 11 - digit) === Number(cnpj[length]);
  };
  return check(12) && check(13);
}
